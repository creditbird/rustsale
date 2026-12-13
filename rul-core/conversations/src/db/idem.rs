//! RS-V4 #168 (P2-6): idempotency keys for the CRM write operations.
//!
//! A write that fails with `TIMEOUT` or `WORKER_EXITED` may still have committed, so the client
//! cannot simply send it again. With a key it can: a write in [`KEYED_OPS`] that carries
//! `"idempotencyKey": "<1..=128 bytes>"` in its args runs like this:
//!
//! 1. `BEGIN IMMEDIATE` (the outer transaction).
//! 2. Look the key up in `rs_idempotency`. Found for the same op: answer the stored reply and
//!    change nothing. Found for another op: answer [`MSG_KEY_REUSED`] and change nothing.
//! 3. Not found: run the operation. Its own `BEGIN` / `COMMIT` / `ROLLBACK` become the savepoint
//!    `rs_op` (`tx_begin` / `tx_commit` / `tx_rollback` read `ST[W_TX_KEYED]`).
//! 4. An `{"ok":..}` reply is stored with the key in the same transaction, then `COMMIT`. The
//!    key row and the operation's rows commit together or not at all, so a crash at any point
//!    either leaves no trace (the retry runs the write) or leaves the key (the retry gets the
//!    stored reply). An `{"err":..}` reply is not stored: what the operation did commits exactly
//!    like an unkeyed call and a retry runs it again.
//!
//! Without the key (or with `null`) the operation runs exactly as before. Keys older than
//! [`IDEM_TTL_S`] seconds are pruned on every stored write. See `docs/v4/WORKER_PROTOCOL.md` §9.

use super::*;
use crate::rt::str_of;

/// The CRM operations that write. Only these honour `idempotencyKey`; a read ignores it.
/// Building the module fails when a name here is not a CRM operation.
pub const KEYED_OPS: &[&str] = &[
    "leads.create",
    "leads.add",
    "leads.update",
    "leads.updateStatus",
    "leadsMore.addActivity",
    "leadsMore.update",
    "leadsMore.delete",
    "deals.create",
    "deals.updateStage",
    "deals.delete",
    "categories.create",
    "categories.delete",
    "categories.addLeads",
    "categories.removeLeads",
    "conversationActions.pinMessage",
    "conversationActions.unpinMessage",
    "conversationActions.linkIdentity",
    "conversationActions.unlinkIdentity",
    "conversationActions.unlinkLead",
    "conversationActions.relinkLead",
    "conversationActions.deleteConversation",
    "conversationActions.createQuickTemplate",
    "conversationActions.updateQuickTemplate",
    "conversationActions.deleteQuickTemplate",
    "conversationActions.markQuickTemplateUsed",
    "conversations.markRead",
    "conv.apply",
    "templates.createTemplate",
    "templates.updateTemplate",
    "templates.deleteTemplate",
    "templates.incrementUsage",
    "templates.createFolder",
    "templates.deleteFolder",
    "templates.createEmailTemplate",
    "templates.updateEmailTemplate",
    "templates.deleteEmailTemplate",
    "templates.saveSmtpServer",
    "templates.deleteSmtpServer",
    "campaigns.createOutreachTemplate",
    "campaigns.updateOutreachTemplate",
    "campaigns.deleteOutreachTemplate",
    "campaigns.createWhatsappCampaign",
    "campaigns.populateWhatsappCampaignRecipients",
    "campaigns.pauseWhatsappCampaign",
    "campaigns.resumeWhatsappCampaign",
    "campaigns.cancelWhatsappCampaign",
    "campaigns.startUnifiedCampaign",
    "campaigns.pauseUnifiedCampaign",
    "campaigns.deleteUnifiedCampaign",
    "campaigns.enrollLeadsIntoCampaign",
    "campaigns.saveUnifiedCampaign",
    "settings.updateCurrency",
    "settings.updateNotifications",
    "settings.setCloseToTray",
    "settings.setDoNotDisturb",
    "settings.setLanguage",
    "ai.editProposal",
    "ai.reviewProposal",
    "facebook.deleteAccount",
    "facebook.schedulePost",
    "facebook.publishPostNow",
    "facebook.cancelScheduledPost",
    "facebook.createCommentAutomation",
    "facebook.updateCommentAutomation",
    "facebook.deleteCommentAutomation",
    "googleMaps.deleteJob",
];

/// The args member that carries the key.
pub const IDEM_FIELD: &str = "idempotencyKey";
/// Longest key in bytes (a UUID is 36).
pub const IDEM_KEY_MAX: i64 = 128;
/// Longest reply that is stored. Write replies are small (`{"ok":id}`, `{"ok":true}`, one row);
/// a longer one rolls the write back and ends with `-102` instead of committing unkeyed.
pub const IDEM_REPLY_MAX: i64 = 65_536;
/// Keys are kept this many seconds (a retry comes within seconds; a day is generous).
pub const IDEM_TTL_S: i64 = 86_400;
/// Domain error: the key was stored by a different operation.
pub const MSG_KEY_REUSED: &str = "Idempotency key was already used by another operation";

const SQL_TABLE: &str = "CREATE TABLE IF NOT EXISTS rs_idempotency(\
key TEXT PRIMARY KEY, op TEXT NOT NULL, reply TEXT NOT NULL, created_at INTEGER NOT NULL);\
CREATE INDEX IF NOT EXISTS rs_idempotency_created ON rs_idempotency(created_at)";
const SQL_GET: &str = "SELECT op, reply FROM rs_idempotency WHERE key = ?1";
const SQL_PUT: &str = "INSERT INTO rs_idempotency(key, op, reply, created_at) \
VALUES (?1, ?2, ?3, CAST(strftime('%s','now') AS INTEGER))";

fn sql_prune() -> String {
    format!(
        "DELETE FROM rs_idempotency WHERE created_at < CAST(strftime('%s','now') AS INTEGER) - {IDEM_TTL_S}"
    )
}

/// Replaces every operation of [`KEYED_OPS`] in `ops` by its keyed wrapper.
///
/// # Errors
/// Builder errors; [`IrError::UnknownOp`] when a name of [`KEYED_OPS`] is not in `ops`.
pub(super) fn wrap(
    m: &mut Module,
    d: &Db,
    ops: Vec<(&'static str, Fid)>,
) -> R<Vec<(&'static str, Fid)>> {
    if let Some(missing) = KEYED_OPS.iter().find(|k| !ops.iter().any(|(n, _)| n == *k)) {
        return Err(IrError::UnknownOp((*missing).to_string()));
    }
    let mut out = Vec::with_capacity(ops.len());
    for (name, fid) in ops {
        if KEYED_OPS.contains(&name) {
            out.push((name, define_keyed(m, d, name, fid)?));
        } else {
            out.push((name, fid));
        }
    }
    Ok(out)
}

#[allow(clippy::too_many_lines)]
fn define_keyed(m: &mut Module, d: &Db, name: &'static str, inner: Fid) -> R<Fid> {
    let d = *d;
    let rt = d.rt;
    let fid = m.declare(
        &format!("keyed_{}", name.replace('.', "_")),
        0,
        &format!("{name} with an optional idempotencyKey (#168)"),
    );
    m.define(fid, |f| {
        // ---- no key: the operation as before -----------------------------------------------
        let z = f.c(0);
        let kn = key(f, &rt, z, IDEM_FIELD)?;
        let absent = f.ltk(kn, 0);
        f.if_(absent, |f| {
            f.call(inner, &[])?;
            f.retk(0);
            Ok(())
        })?;
        let k = str_of(f, &rt, kn)?;
        let not_str = f.ltk(k, 0);
        let kl = slen(f, k);
        let empty = f.lek(kl, 0);
        let long = f.gtk(kl, IDEM_KEY_MAX);
        let bad = f.mor(not_str, empty);
        let bad = f.mor(bad, long);
        f.if_(bad, |f| {
            sticky(f, &rt, ERR_INVALID_REQUEST)?;
            f.retk(0);
            Ok(())
        })?;
        let db = get_db(f, &d)?;

        // Ends the outer transaction without keeping anything.
        let rollback = |f: &mut Fb<'_>| -> R<()> {
            let s = sql_s(f, &rt, "ROLLBACK")?;
            f.call(d.d_exec, &[db, s])?;
            Ok(())
        };
        // A database failure: the error replaces any reply, nothing is kept, the op ends.
        let abort = |f: &mut Fb<'_>| -> R<()> {
            let z = f.c(0);
            f.st64k(ST, W_OUT, z);
            f.call(d.e_db, &[db])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        };

        // ---- 1. outer transaction ----------------------------------------------------------
        let s = sql_s(f, &rt, "BEGIN IMMEDIATE")?;
        let rc = f.call(d.d_exec, &[db, s])?;
        let failed = f.nek(rc, 0);
        f.if_(failed, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        let s = sql_s(f, &rt, SQL_TABLE)?;
        let rc = f.call(d.d_exec, &[db, s])?;
        let failed = f.nek(rc, 0);
        f.if_(failed, |f| abort(f))?;

        // ---- 2. a stored reply -------------------------------------------------------------
        let s = sql_s(f, &rt, SQL_GET)?;
        let stmt = f.call(d.d_prep, &[db, s])?;
        let failed = f.eqk(stmt, 0);
        f.if_(failed, |f| abort(f))?;
        let one = f.c(1);
        f.call(d.b_text, &[stmt, one, k])?;
        let rc = f.ffi_call(d.f_step, &[stmt])?;
        let row = f.eqk(rc, SQLITE_ROW);
        f.if_(row, |f| {
            let c0 = f.c(0);
            let prev = f.call(d.c_text, &[stmt, c0])?;
            let same = eq_lit(f, &rt, prev, name)?;
            let other = f.not(same);
            f.if_(other, |f| {
                f.ffi_call(d.f_fin, &[stmt])?;
                rollback(f)?;
                lit(f, &rt, &format!("{{\"err\":\"{MSG_KEY_REUSED}\"}}"))?;
                f.retk(0);
                Ok(())
            })?;
            let c1 = f.c(1);
            let n = f.ffi_call(d.f_cbytes, &[stmt, c1])?;
            let pos = f.ld64k(ST, W_OUT);
            let cap = f.rlen(OUT);
            let room = f.sub(cap, pos);
            let over = f.gt(n, room);
            f.if_(over, |f| {
                f.ffi_call(d.f_fin, &[stmt])?;
                rollback(f)?;
                sticky(f, &rt, ERR_OUT_TOO_SMALL)?;
                f.retk(0);
                Ok(())
            })?;
            let c1 = f.c(1);
            let r = f.call(d.c_text, &[stmt, c1])?;
            f.call(rt.os, &[r])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        let done = f.eqk(rc, SQLITE_DONE);
        let failed = f.not(done);
        f.if_(failed, |f| {
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[stmt])?;

        // ---- 3. the operation, its own transaction as the savepoint `rs_op` ----------------
        let on = f.c(1);
        f.st64k(ST, W_TX_KEYED, on);
        f.call(inner, &[])?;
        let off = f.c(0);
        f.st64k(ST, W_TX_KEYED, off);
        // SQLite already ended the transaction (a rollback on a hard error): keep the reply.
        let ac = f.ffi_call(d.f_autocommit, &[db])?;
        let ended = f.nek(ac, 0);
        f.ret_if(ended, 0)?;
        let e = f.ld64k(ST, W_ERR);
        let n = f.ld64k(ST, W_OUT);
        let clean = f.eqk(e, 0);
        // `{"ok":` + a value + `}`.
        let sized = f.gtk(n, 6);
        let maybe = f.mand(clean, sized);
        let ok = f.vark(0)?;
        f.if_(maybe, |f| {
            let two = f.c(2);
            let b = f.ld8(OUT, two);
            let is_ok = f.eqk(b, i64::from(b'o'));
            f.if_(is_ok, |f| {
                f.setk(ok, 1);
                Ok(())
            })
        })?;
        let okv = f.get(ok);
        let not_ok = f.eqk(okv, 0);
        f.if_(not_ok, |f| {
            // Not stored: the operation's changes commit as without a key.
            let s = sql_s(f, &rt, "COMMIT")?;
            let rc = f.call(d.d_exec, &[db, s])?;
            let bad = f.nek(rc, 0);
            f.if_(bad, |f| {
                let e = f.ld64k(ST, W_ERR);
                let clean = f.eqk(e, 0);
                f.if_(clean, |f| {
                    let z = f.c(0);
                    f.st64k(ST, W_OUT, z);
                    f.call(d.e_db, &[db])?;
                    Ok(())
                })?;
                rollback(f)
            })?;
            f.retk(0);
            Ok(())
        })?;

        // ---- 4. store the reply with the key, then commit both ----------------------------
        let n = f.ld64k(ST, W_OUT);
        let big = f.gtk(n, IDEM_REPLY_MAX);
        f.if_(big, |f| {
            rollback(f)?;
            sticky(f, &rt, ERR_OUT_TOO_SMALL)?;
            f.retk(0);
            Ok(())
        })?;
        let st = sb_open(f)?;
        let z = f.c(0);
        f.for_range(z, n, |f, i, _| {
            let iv = f.get(i);
            let b = f.ld8(OUT, iv);
            f.call(rt.sb_b, &[b])?;
            Ok(())
        })?;
        let reply = sb_close(f, st);
        // The copy ran out of scratch space (sticky error): keep nothing.
        let e = f.ld64k(ST, W_ERR);
        let full = f.nek(e, 0);
        f.if_(full, |f| {
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        let s = sql_s(f, &rt, SQL_PUT)?;
        let put = f.call(d.d_prep, &[db, s])?;
        let failed = f.eqk(put, 0);
        f.if_(failed, |f| abort(f))?;
        let opn = s_lit(f, &rt, name)?;
        for (i, v) in [(1, k), (2, opn), (3, reply)] {
            let idx = f.c(i);
            f.call(d.b_text, &[put, idx, v])?;
        }
        let rc = f.ffi_call(d.f_step, &[put])?;
        let bad = f.nek(rc, SQLITE_DONE);
        f.if_(bad, |f| {
            let z = f.c(0);
            f.st64k(ST, W_OUT, z);
            f.call(d.e_db, &[db])?;
            f.ffi_call(d.f_fin, &[put])?;
            rollback(f)?;
            f.retk(0);
            Ok(())
        })?;
        f.ffi_call(d.f_fin, &[put])?;
        // Best effort: an old key that stays a little longer does no harm.
        let s = sql_s(f, &rt, &sql_prune())?;
        f.call(d.d_exec, &[db, s])?;
        let s = sql_s(f, &rt, "COMMIT")?;
        let rc = f.call(d.d_exec, &[db, s])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| abort(f))?;
        Ok(f.c(0))
    })?;
    Ok(fid)
}
