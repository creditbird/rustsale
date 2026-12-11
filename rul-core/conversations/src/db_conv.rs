//! RS-V4 #133 (part B, milestone M1a): conversation ingest on the `db` Rul module.
//!
//! Two operations on the `rustsale_crm_exec` entry point (no new C export, so the ABI header and
//! `check-abi-header` counts do not change):
//!
//! * `conv.apply` — v3 `ConversationRepository::apply_normalized_message`, insert and dedupe
//!   paths for a direct/group message with attachments;
//! * `conv.count` — v3 `ConversationRepository::message_count`.
//!
//! The request is the *normalised* message (what `rustsale_conv_normalize` produces), flattened:
//! `{h, channel, providerAccountKey, accountDisplayName?, participant?:{identityNamespace,
//! externalId, displayName?, avatarUrl?, leadId?}, senderIsParticipant, externalThreadId, kind,
//! conversationTitle?, direction, providerMessageId?, providerClientMessageId?, localRequestId?,
//! contentType, textContent?, contentJson (a JSON *string*), rawPayloadJson? (string),
//! providerTimestamp?, ingestedAt, status, attachments?:[{providerAttachmentId?, mediaType,
//! mimeType?, fileName?, sizeBytes?, remoteUrl?, thumbnailUrl?, metadataJson? (string)}]}`.
//!
//! Everything runs in one `BEGIN IMMEDIATE` transaction. Paths that v3 handles but this
//! milestone does not port yet FAIL CLOSED with `{"err":"unsupported: ... (RS-V4 #133 M1b)"}`
//! and roll back, they never take a different behaviour silently (see `docs/v4/rul-core-db.md`
//! §6): replies, mentions, tombstoned conversations, Zalo identity merges, Zalo account aliases,
//! pending-reaction replay, outbox/forward bookkeeping on a dedupe hit, inbound read sweeps of
//! earlier outbound messages and the `conversation_deltas` event.

use crate::db::{bail_on_err, get_db, prep_or_fail, req_s, sql_s, Db, SQLITE_DONE, SQLITE_ROW};
use crate::ir::{Fb, Fid, IrError, Module, V};
use crate::rt::{arg, eq_lit, key, kind, lit, oi64, sget, Rt};

type R<T> = Result<T, IrError>;

const ACCOUNT_SQL: &str = "INSERT INTO channel_accounts \
(channel, provider_account_key, display_name, connection_status, capabilities_json, created_at, updated_at) \
VALUES (?1, ?2, ?3, 'disconnected', '{}', ?4, ?4) \
ON CONFLICT(channel, provider_account_key) DO UPDATE SET \
display_name = COALESCE(excluded.display_name, channel_accounts.display_name), \
updated_at = excluded.updated_at RETURNING id";

const IDENTITY_SQL: &str = "INSERT INTO channel_identities \
(lead_id, channel, identity_namespace, external_id, display_name, avatar_url, link_source, created_at, updated_at) \
VALUES (?1, ?2, ?3, ?4, ?5, ?6, CASE WHEN ?1 IS NOT NULL THEN 'provider_match' ELSE 'unlinked' END, ?7, ?7) \
ON CONFLICT(channel, identity_namespace, external_id) WHERE channel_account_id IS NULL DO UPDATE SET \
lead_id = COALESCE(channel_identities.lead_id, excluded.lead_id), \
display_name = COALESCE(excluded.display_name, channel_identities.display_name), \
avatar_url = COALESCE(excluded.avatar_url, channel_identities.avatar_url), \
updated_at = excluded.updated_at RETURNING id";

/// Zalo: how many identity rows share the UID (more than one means a merge, M1b), and their id.
const ZALO_FIND_SQL: &str = "SELECT COUNT(*), COALESCE(MAX(id), 0), \
COALESCE(MAX(CASE WHEN identity_namespace = 'zalo_uid' THEN 1 ELSE 0 END), 0), \
CASE WHEN LOWER(TRIM(?1)) IN ('', '0', '-1', 'null', 'undefined') THEN 1 ELSE 0 END \
FROM channel_identities WHERE channel = 'zalo' AND external_id = TRIM(?1)";

/// Single canonical row: the v3 `canonicalize_zalo_uid_tx` UPDATE with one existing row.
const ZALO_UPDATE_SQL: &str = "UPDATE channel_identities SET \
lead_id = COALESCE(lead_id, ?2), \
display_name = COALESCE(NULLIF(TRIM(?3), ''), NULLIF(TRIM(display_name), ''), display_name), \
avatar_url = COALESCE(NULLIF(TRIM(?4), ''), NULLIF(TRIM(avatar_url), ''), avatar_url), \
link_source = CASE WHEN COALESCE(lead_id, ?2) IS NOT NULL THEN link_source ELSE 'unlinked' END, \
link_confidence = CASE WHEN COALESCE(lead_id, ?2) IS NOT NULL THEN COALESCE(link_confidence, 0.8) ELSE 0.0 END, \
verified_at = CASE WHEN COALESCE(lead_id, ?2) IS NOT NULL THEN verified_at ELSE NULL END, \
updated_at = ?5 WHERE id = ?1";

const ZALO_INSERT_SQL: &str = "INSERT INTO channel_identities \
(lead_id, channel, identity_namespace, external_id, display_name, avatar_url, profile_sync_attempts, \
link_source, link_confidence, created_at, updated_at) \
VALUES (?1, 'zalo', 'zalo_uid', TRIM(?2), NULLIF(TRIM(?3), ''), NULLIF(TRIM(?4), ''), 0, \
CASE WHEN ?1 IS NOT NULL THEN 'provider_match' ELSE 'unlinked' END, \
CASE WHEN ?1 IS NOT NULL THEN 0.8 ELSE 0.0 END, ?5, ?5) RETURNING id";

const TOMBSTONE_SQL: &str = "SELECT COUNT(*) FROM deleted_conversations \
WHERE channel_account_id = ?1 AND external_thread_id = ?2 AND kind = ?3";

const CONV_SQL: &str = "INSERT INTO channel_conversations \
(channel_account_id, external_thread_id, kind, title, status, last_message_at, last_synced_at, created_at, updated_at) \
VALUES (?1, ?2, ?3, ?4, 'active', ?5, ?6, ?6, ?6) \
ON CONFLICT(channel_account_id, external_thread_id, kind) DO UPDATE SET \
title = COALESCE(excluded.title, channel_conversations.title), \
last_message_at = CASE WHEN channel_conversations.last_message_at IS NULL \
OR excluded.last_message_at > channel_conversations.last_message_at \
THEN excluded.last_message_at ELSE channel_conversations.last_message_at END, \
last_synced_at = excluded.last_synced_at, updated_at = excluded.updated_at RETURNING id";

const PARTICIPANT_SQL: &str = "INSERT INTO conversation_participants \
(conversation_id, identity_id, participant_role) VALUES (?1, ?2, 'member') \
ON CONFLICT(conversation_id, identity_id) DO NOTHING";

/// Existing message by provider id, then client id, then local request id (v3 order).
const DEDUPE_SQL: &str = "SELECT COALESCE(\
(SELECT id FROM messages WHERE conversation_id = ?1 AND ?2 IS NOT NULL AND provider_message_id = ?2), \
(SELECT id FROM messages WHERE conversation_id = ?1 AND ?3 IS NOT NULL AND TRIM(?3) != '' \
 AND provider_client_message_id = ?3), \
(SELECT id FROM messages WHERE ?4 IS NOT NULL AND local_request_id = ?4), 0)";

const UPDATE_DUP_SQL: &str = "UPDATE messages SET \
provider_message_id = COALESCE(provider_message_id, ?2), \
provider_client_message_id = COALESCE(?3, provider_client_message_id), \
provider_timestamp = COALESCE(provider_timestamp, ?4), \
raw_payload_json = COALESCE(?5, raw_payload_json), \
status = CASE WHEN status IN ('sending', 'queued', 'failed') THEN 'sent' ELSE status END \
WHERE id = ?1";

const OUTBOX_DONE_SQL: &str = "UPDATE message_outbox_jobs SET status = 'completed', \
completed_at = ?2, updated_at = ?2 WHERE message_id = ?1 \
AND status IN ('pending', 'running', 'retry_wait', 'failed')";

/// `1` when a duplicate hit would need the send-batch / forward bookkeeping (M1b).
const BATCH_SQL: &str = "SELECT COUNT(*) FROM messages WHERE id = ?1 AND send_batch_id IS NOT NULL";

const INSERT_MSG_SQL: &str = "INSERT INTO messages \
(conversation_id, sender_identity_id, direction, provider_message_id, provider_client_message_id, \
local_request_id, content_type, text_content, content_json, raw_payload_json, provider_timestamp, \
ingested_at, status) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)";

const INSERT_ATT_SQL: &str = "INSERT INTO message_attachments \
(message_id, provider_attachment_id, attachment_type, mime_type, file_name, size_bytes, remote_url, \
thumbnail_url, metadata_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)";

/// Anything the inbound read sweep would touch (earlier outbound messages in the thread) or
/// replayable reactions: not ported in M1a.
const SWEEP_SQL: &str = "SELECT (SELECT COUNT(*) FROM messages WHERE conversation_id = ?1 \
AND direction = 'outbound') + (SELECT COUNT(*) FROM pending_message_reactions)";

const OUTBOUND_READ_SQL: &str = "UPDATE messages SET status = 'read' WHERE conversation_id = ?1 \
AND direction = 'inbound' AND status != 'read'";

const COUNT_SQL: &str = "SELECT COUNT(*) FROM messages";

fn unsupported(f: &mut Fb<'_>, rt: &Rt, what: &str) -> R<()> {
    lit(f, rt, "{\"err\":\"unsupported: ")?;
    lit(f, rt, what)?;
    lit(f, rt, " (RS-V4 #133 M1b)\"}")?;
    f.retk(0);
    Ok(())
}

/// Binds text parameter `idx` from `obj[name]` (NULL when absent).
fn bind_str(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, obj: V, name: &str) -> R<()> {
    let s = sget(f, &d.rt, obj, name)?;
    let i = f.c(idx);
    f.call(d.b_text, &[stmt, i, s])?;
    Ok(())
}

/// Binds integer parameter `idx` from `obj[name]` (NULL unless it is a JSON integer).
fn bind_int(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, obj: V, name: &str) -> R<()> {
    let rt = d.rt;
    let n = key(f, &rt, obj, name)?;
    let i = f.c(idx);
    let ok = f.gek(n, 0);
    f.if_else(
        ok,
        |f| {
            let k = kind(f, &rt, n)?;
            let is_num = f.eqk(k, 4);
            f.if_else(
                is_num,
                |f| {
                    let v = f.call(rt.j.read_i64, &[n])?;
                    f.ffi_call(d.f_bint, &[stmt, i, v])?;
                    Ok(())
                },
                |f| {
                    f.ffi_call(d.f_bnull, &[stmt, i])?;
                    Ok(())
                },
            )
        },
        |f| {
            f.ffi_call(d.f_bnull, &[stmt, i])?;
            Ok(())
        },
    )
}

/// Binds an id local: NULL when `v <= 0`.
fn bind_id(f: &mut Fb<'_>, d: &Db, stmt: V, idx: i64, v: V) -> R<()> {
    let i = f.c(idx);
    let none = f.lek(v, 0);
    f.if_else(
        none,
        |f| {
            f.ffi_call(d.f_bnull, &[stmt, i])?;
            Ok(())
        },
        |f| {
            f.ffi_call(d.f_bint, &[stmt, i, v])?;
            Ok(())
        },
    )
}

/// Steps a statement that must return one integer row; fails the operation otherwise.
/// Returns the integer of column `col` and finalizes the statement.
fn one_int(f: &mut Fb<'_>, d: &Db, db: V, stmt: V, col: i64) -> R<V> {
    let rc = f.ffi_call(d.f_step, &[stmt])?;
    let bad = f.nek(rc, SQLITE_ROW);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })?;
    let c = f.c(col);
    let v = f.ffi_call(d.f_cint, &[stmt, c])?;
    f.ffi_call(d.f_fin, &[stmt])?;
    Ok(v)
}

/// Steps a write statement to completion; fails the operation otherwise.
fn done(f: &mut Fb<'_>, d: &Db, db: V, stmt: V) -> R<()> {
    let rc = f.ffi_call(d.f_step, &[stmt])?;
    let bad = f.nek(rc, SQLITE_DONE);
    f.if_(bad, |f| {
        f.call(d.e_db, &[db])?;
        f.ffi_call(d.f_fin, &[stmt])?;
        f.retk(0);
        Ok(())
    })?;
    f.ffi_call(d.f_fin, &[stmt])?;
    Ok(())
}

/// `{channel account}`: upsert, returns the id (`0` = failure already written).
fn define_account(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let db = arg(f, 0);
        let z = f.c(0);
        let stmt = prep_or_fail(f, &d, db, ACCOUNT_SQL)?;
        bind_str(f, &d, stmt, 1, z, "channel")?;
        bind_str(f, &d, stmt, 2, z, "providerAccountKey")?;
        bind_str(f, &d, stmt, 3, z, "accountDisplayName")?;
        bind_str(f, &d, stmt, 4, z, "ingestedAt")?;
        one_int(f, &d, db, stmt, 0)
    })
}

/// Participant identity: returns its id, `-1` when the message has no participant, `0` on failure.
fn define_identity(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let rt = d.rt;
        let db = arg(f, 0);
        let z = f.c(0);
        let p = key(f, &rt, z, "participant")?;
        let none = f.ltk(p, 0);
        f.ret_if(none, -1)?;
        let ch = sget(f, &rt, z, "channel")?;
        let zalo = eq_lit(f, &rt, ch, "zalo")?;
        f.if_(zalo, |f| {
            let ext = sget(f, &rt, p, "externalId")?;
            let stmt = prep_or_fail(f, &d, db, ZALO_FIND_SQL)?;
            let one = f.c(1);
            f.call(d.b_text, &[stmt, one, ext])?;
            let rc = f.ffi_call(d.f_step, &[stmt])?;
            let badrc = f.nek(rc, SQLITE_ROW);
            f.if_(badrc, |f| {
                f.call(d.e_db, &[db])?;
                f.ffi_call(d.f_fin, &[stmt])?;
                f.retk(0);
                Ok(())
            })?;
            let c0 = f.c(0);
            let count = f.ffi_call(d.f_cint, &[stmt, c0])?;
            let c1 = f.c(1);
            let id = f.ffi_call(d.f_cint, &[stmt, c1])?;
            let c2 = f.c(2);
            let canon = f.ffi_call(d.f_cint, &[stmt, c2])?;
            let c3 = f.c(3);
            let invalid = f.ffi_call(d.f_cint, &[stmt, c3])?;
            f.ffi_call(d.f_fin, &[stmt])?;
            let inv = f.nek(invalid, 0);
            f.if_(inv, |f| {
                unsupported(f, &rt, "invalid Zalo UID")?;
                Ok(())
            })?;
            let many = f.gek(count, 2);
            f.if_(many, |f| {
                unsupported(f, &rt, "merging duplicate Zalo identities")?;
                Ok(())
            })?;
            let one_row = f.eqk(count, 1);
            f.if_(one_row, |f| {
                let not_canon = f.eqk(canon, 0);
                f.if_(not_canon, |f| {
                    unsupported(f, &rt, "re-keying a legacy Zalo identity")?;
                    Ok(())
                })?;
                let u = prep_or_fail(f, &d, db, ZALO_UPDATE_SQL)?;
                let i1 = f.c(1);
                f.ffi_call(d.f_bint, &[u, i1, id])?;
                bind_int(f, &d, u, 2, p, "leadId")?;
                bind_str(f, &d, u, 3, p, "displayName")?;
                bind_str(f, &d, u, 4, p, "avatarUrl")?;
                bind_str(f, &d, u, 5, z, "ingestedAt")?;
                done(f, &d, db, u)?;
                f.ret(id);
                Ok(())
            })?;
            let ins = prep_or_fail(f, &d, db, ZALO_INSERT_SQL)?;
            bind_int(f, &d, ins, 1, p, "leadId")?;
            let i2 = f.c(2);
            f.call(d.b_text, &[ins, i2, ext])?;
            bind_str(f, &d, ins, 3, p, "displayName")?;
            bind_str(f, &d, ins, 4, p, "avatarUrl")?;
            bind_str(f, &d, ins, 5, z, "ingestedAt")?;
            let new_id = one_int(f, &d, db, ins, 0)?;
            f.ret(new_id);
            Ok(())
        })?;
        let stmt = prep_or_fail(f, &d, db, IDENTITY_SQL)?;
        bind_int(f, &d, stmt, 1, p, "leadId")?;
        bind_str(f, &d, stmt, 2, z, "channel")?;
        bind_str(f, &d, stmt, 3, p, "identityNamespace")?;
        bind_str(f, &d, stmt, 4, p, "externalId")?;
        bind_str(f, &d, stmt, 5, p, "displayName")?;
        bind_str(f, &d, stmt, 6, p, "avatarUrl")?;
        bind_str(f, &d, stmt, 7, z, "ingestedAt")?;
        one_int(f, &d, db, stmt, 0)
    })
}

/// Conversation upsert (after the tombstone check): returns the id, `0` on failure.
fn define_conversation(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let rt = d.rt;
        let db = arg(f, 0);
        let acc = arg(f, 1);
        let z = f.c(0);
        let t = prep_or_fail(f, &d, db, TOMBSTONE_SQL)?;
        bind_id(f, &d, t, 1, acc)?;
        bind_str(f, &d, t, 2, z, "externalThreadId")?;
        bind_str(f, &d, t, 3, z, "kind")?;
        let tomb = one_int(f, &d, db, t, 0)?;
        let has = f.gek(tomb, 1);
        f.if_(has, |f| {
            unsupported(f, &rt, "message into a deleted (tombstoned) conversation")?;
            Ok(())
        })?;
        let stmt = prep_or_fail(f, &d, db, CONV_SQL)?;
        bind_id(f, &d, stmt, 1, acc)?;
        bind_str(f, &d, stmt, 2, z, "externalThreadId")?;
        bind_str(f, &d, stmt, 3, z, "kind")?;
        bind_str(f, &d, stmt, 4, z, "conversationTitle")?;
        // last_message_at = provider timestamp, else the ingest time.
        let ts = sget(f, &rt, z, "providerTimestamp")?;
        let ing = sget(f, &rt, z, "ingestedAt")?;
        let have = f.gek(ts, 0);
        let at = f.vark(0)?;
        f.set(at, ing);
        f.if_(have, |f| {
            f.set(at, ts);
            Ok(())
        })?;
        let atv = f.get(at);
        let i5 = f.c(5);
        f.call(d.b_text, &[stmt, i5, atv])?;
        let i6 = f.c(6);
        f.call(d.b_text, &[stmt, i6, ing])?;
        one_int(f, &d, db, stmt, 0)
    })
}

/// Links the sender identity to the conversation (idempotent). Returns `1`, or `0` when the
/// failure is already written: the caller must roll the transaction back (never `retk(0)` from
/// the op body itself, that would leave `BEGIN IMMEDIATE` open on the writer connection).
fn define_participant(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let db = arg(f, 0);
        let conv = arg(f, 1);
        let ident = arg(f, 2);
        let s = prep_or_fail(f, &d, db, PARTICIPANT_SQL)?;
        bind_id(f, &d, s, 1, conv)?;
        bind_id(f, &d, s, 2, ident)?;
        done(f, &d, db, s)?;
        Ok(f.c(1))
    })
}

/// Attachment rows of a NEW message.
fn define_attachments(m: &mut Module, d: &Db, fid: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let rt = d.rt;
        let db = arg(f, 0);
        let msg = arg(f, 1);
        let z = f.c(0);
        let arr = key(f, &rt, z, "attachments")?;
        let ing = sget(f, &rt, z, "ingestedAt")?;
        crate::rt::for_each(f, &rt, arr, |f, el, _| {
            let stmt = prep_or_fail(f, &d, db, INSERT_ATT_SQL)?;
            bind_id(f, &d, stmt, 1, msg)?;
            bind_str(f, &d, stmt, 2, el, "providerAttachmentId")?;
            bind_str(f, &d, stmt, 3, el, "mediaType")?;
            bind_str(f, &d, stmt, 4, el, "mimeType")?;
            bind_str(f, &d, stmt, 5, el, "fileName")?;
            bind_int(f, &d, stmt, 6, el, "sizeBytes")?;
            bind_str(f, &d, stmt, 7, el, "remoteUrl")?;
            bind_str(f, &d, stmt, 8, el, "thumbnailUrl")?;
            bind_str(f, &d, stmt, 9, el, "metadataJson")?;
            let i10 = f.c(10);
            f.call(d.b_text, &[stmt, i10, ing])?;
            done(f, &d, db, stmt)
        })?;
        Ok(f.c(1))
    })
}

/// Returns `{ok:{...}}` fields: writes the answer. Args: db, account, conversation, identity.
fn define_message(m: &mut Module, d: &Db, fid: Fid, attachments: Fid) -> R<()> {
    let d = *d;
    m.define(fid, move |f| {
        let rt = d.rt;
        let db = arg(f, 0);
        let acc = arg(f, 1);
        let conv = arg(f, 2);
        let ident = arg(f, 3);
        let z = f.c(0);
        let dd = prep_or_fail(f, &d, db, DEDUPE_SQL)?;
        bind_id(f, &d, dd, 1, conv)?;
        bind_str(f, &d, dd, 2, z, "providerMessageId")?;
        bind_str(f, &d, dd, 3, z, "providerClientMessageId")?;
        bind_str(f, &d, dd, 4, z, "localRequestId")?;
        let existing = one_int(f, &d, db, dd, 0)?;
        let dup = f.gek(existing, 1);
        let msg = f.vark(0)?;
        f.set(msg, existing);
        let dir = sget(f, &rt, z, "direction")?;
        let outbound = eq_lit(f, &rt, dir, "outbound")?;
        let inbound = eq_lit(f, &rt, dir, "inbound")?;
        f.if_else(
            dup,
            |f| {
                let b = prep_or_fail(f, &d, db, BATCH_SQL)?;
                bind_id(f, &d, b, 1, existing)?;
                let batch = one_int(f, &d, db, b, 0)?;
                let has_batch = f.gek(batch, 1);
                f.if_(has_batch, |f| {
                    unsupported(f, &rt, "duplicate of a message in a send batch")?;
                    Ok(())
                })?;
                let atts = key(f, &rt, z, "attachments")?;
                let na = f.call(rt.j.size, &[atts])?;
                let any = f.gek(na, 1);
                f.if_(any, |f| {
                    unsupported(f, &rt, "attachment merge on a duplicate message")?;
                    Ok(())
                })?;
                let u = prep_or_fail(f, &d, db, UPDATE_DUP_SQL)?;
                bind_id(f, &d, u, 1, existing)?;
                bind_str(f, &d, u, 2, z, "providerMessageId")?;
                bind_str(f, &d, u, 3, z, "providerClientMessageId")?;
                bind_str(f, &d, u, 4, z, "providerTimestamp")?;
                bind_str(f, &d, u, 5, z, "rawPayloadJson")?;
                done(f, &d, db, u)?;
                let o = prep_or_fail(f, &d, db, OUTBOX_DONE_SQL)?;
                bind_id(f, &d, o, 1, existing)?;
                bind_str(f, &d, o, 2, z, "ingestedAt")?;
                done(f, &d, db, o)
            },
            |f| {
                let ins = prep_or_fail(f, &d, db, INSERT_MSG_SQL)?;
                bind_id(f, &d, ins, 1, conv)?;
                // Only a sender that is the participant has a sender identity.
                let sip = key(f, &rt, z, "senderIsParticipant")?;
                let sipk = kind(f, &rt, sip)?;
                let is_true = f.eqk(sipk, 2);
                let i2 = f.c(2);
                f.if_else(
                    is_true,
                    |f| bind_id(f, &d, ins, 2, ident),
                    |f| {
                        f.ffi_call(d.f_bnull, &[ins, i2])?;
                        Ok(())
                    },
                )?;
                bind_str(f, &d, ins, 3, z, "direction")?;
                bind_str(f, &d, ins, 4, z, "providerMessageId")?;
                bind_str(f, &d, ins, 5, z, "providerClientMessageId")?;
                bind_str(f, &d, ins, 6, z, "localRequestId")?;
                bind_str(f, &d, ins, 7, z, "contentType")?;
                bind_str(f, &d, ins, 8, z, "textContent")?;
                bind_str(f, &d, ins, 9, z, "contentJson")?;
                bind_str(f, &d, ins, 10, z, "rawPayloadJson")?;
                bind_str(f, &d, ins, 11, z, "providerTimestamp")?;
                bind_str(f, &d, ins, 12, z, "ingestedAt")?;
                bind_str(f, &d, ins, 13, z, "status")?;
                done(f, &d, db, ins)?;
                let id = f.ffi_call(d.f_lastid, &[db])?;
                f.set(msg, id);
                // 0 = the helper wrote the error: fail the message so the op rolls back.
                let ok = f.call(attachments, &[db, id])?;
                let bad = f.eqk(ok, 0);
                f.if_(bad, |f| {
                    f.retk(0);
                    Ok(())
                })
            },
        )?;
        let mid = f.get(msg);
        let zero_c = f.c(0);
        // Implicit read (v3 `apply_implicit_conversation_read_tx`).
        f.if_(outbound, |f| {
            let r = prep_or_fail(f, &d, db, OUTBOUND_READ_SQL)?;
            bind_id(f, &d, r, 1, conv)?;
            done(f, &d, db, r)
        })?;
        f.if_(inbound, |f| {
            let kd = sget(f, &rt, z, "kind")?;
            let direct = eq_lit(f, &rt, kd, "direct")?;
            f.if_(direct, |f| {
                let s = prep_or_fail(f, &d, db, SWEEP_SQL)?;
                bind_id(f, &d, s, 1, conv)?;
                let n = one_int(f, &d, db, s, 0)?;
                let some = f.gek(n, 1);
                f.if_(some, |f| {
                    unsupported(
                        f,
                        &rt,
                        "read sweep of earlier outbound messages / pending reactions",
                    )?;
                    Ok(())
                })
            })
        })?;
        let _ = acc;
        // Negative = duplicate hit.
        let neg = f.sub(zero_c, mid);
        let out = f.vark(0)?;
        f.set(out, mid);
        f.if_(dup, |f| {
            f.set(out, neg);
            Ok(())
        })?;
        Ok(f.get(out))
    })
}

/// Declares and defines the conversation operations; returns `(name, fid)` pairs.
///
/// # Errors
/// Builder errors.
pub(crate) fn define_conv_ops(m: &mut Module, d: &Db) -> R<Vec<(&'static str, Fid)>> {
    let rt = d.rt;
    let account = m.declare("c_account", 1, "(db) -> channel account id | 0");
    let identity = m.declare("c_identity", 1, "(db) -> identity id | -1 none | 0");
    let conversation = m.declare("c_conv", 2, "(db, account) -> conversation id | 0");
    let attachments = m.declare("c_atts", 2, "(db, message) -> 1 | 0");
    let participant = m.declare("c_part", 3, "(db, conv, identity) -> 1 | 0");
    let message = m.declare(
        "c_msg",
        4,
        "(db, account, conv, identity) -> message id | 0",
    );
    define_account(m, d, account)?;
    define_identity(m, d, identity)?;
    define_conversation(m, d, conversation)?;
    define_attachments(m, d, attachments)?;
    define_participant(m, d, participant)?;
    define_message(m, d, message, attachments)?;

    let mut ops: Vec<(&'static str, Fid)> = Vec::new();

    let o = m.declare(
        "op_conv_apply",
        0,
        "{h,...normalised message} -> {ok:{...}} | {err}",
    );
    ops.push(("conv.apply", o));
    let dd = *d;
    m.define(o, move |f| {
        let d = dd;
        let db = get_db(f, &d)?;
        let z = f.c(0);
        for name in [
            "channel",
            "providerAccountKey",
            "externalThreadId",
            "kind",
            "direction",
        ] {
            req_s(f, &rt, z, name)?;
        }
        for name in ["contentType", "contentJson", "ingestedAt", "status"] {
            req_s(f, &rt, z, name)?;
        }
        bail_on_err(f)?;
        // Not ported yet: fail closed before touching the database.
        let reply = key(f, &rt, z, "reply")?;
        let has_reply = f.gek(reply, 0);
        f.if_(has_reply, |f| unsupported(f, &rt, "reply resolution"))?;
        let ment = key(f, &rt, z, "mentions")?;
        let nm = f.call(rt.j.size, &[ment])?;
        let has_m = f.gek(nm, 1);
        f.if_(has_m, |f| unsupported(f, &rt, "mentions"))?;
        let begin = sql_s(f, &rt, "BEGIN IMMEDIATE")?;
        let rc = f.call(d.d_exec, &[db, begin])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            f.retk(0);
            Ok(())
        })?;
        // One failure path: the helper already wrote the error, roll the transaction back.
        let rb = |f: &mut Fb<'_>| -> R<()> {
            let r = sql_s(f, &rt, "ROLLBACK")?;
            f.call(d.d_exec, &[db, r])?;
            f.retk(0);
            Ok(())
        };
        let acc = f.call(account, &[db])?;
        let bad = f.eqk(acc, 0);
        f.if_(bad, |f| rb(f))?;
        let ident = f.call(identity, &[db])?;
        let bad = f.eqk(ident, 0);
        f.if_(bad, |f| rb(f))?;
        let conv = f.call(conversation, &[db, acc])?;
        let bad = f.eqk(conv, 0);
        f.if_(bad, |f| rb(f))?;
        let p = key(f, &rt, z, "participant")?;
        let has_p = f.gek(p, 0);
        let have_ident = f.gek(ident, 1);
        let link = f.mand(has_p, have_ident);
        f.if_(link, |f| {
            let ok = f.call(participant, &[db, conv, ident])?;
            let bad = f.eqk(ok, 0);
            f.if_(bad, |f| rb(f))
        })?;
        let mi = f.call(message, &[db, acc, conv, ident])?;
        let bad = f.eqk(mi, 0);
        f.if_(bad, |f| rb(f))?;
        let commit = sql_s(f, &rt, "COMMIT")?;
        let rc = f.call(d.d_exec, &[db, commit])?;
        let bad = f.nek(rc, 0);
        f.if_(bad, |f| {
            f.call(d.e_db, &[db])?;
            rb(f)
        })?;
        lit(f, &rt, "{\"ok\":{\"channelAccountId\":")?;
        oi64(f, &rt, acc)?;
        lit(f, &rt, ",\"identityId\":")?;
        let has_i = f.gek(ident, 1);
        f.if_else(has_i, |f| oi64(f, &rt, ident), |f| lit(f, &rt, "null"))?;
        lit(f, &rt, ",\"conversationId\":")?;
        oi64(f, &rt, conv)?;
        lit(f, &rt, ",\"messageId\":")?;
        let zero = f.c(0);
        let dup = f.lt(mi, zero);
        let neg = f.sub(zero, mi);
        let id = f.vark(0)?;
        f.set(id, mi);
        f.if_(dup, |f| {
            f.set(id, neg);
            Ok(())
        })?;
        let idv = f.get(id);
        oi64(f, &rt, idv)?;
        lit(f, &rt, ",\"duplicate\":")?;
        f.if_else(dup, |f| lit(f, &rt, "true"), |f| lit(f, &rt, "false"))?;
        lit(f, &rt, "}}")?;
        Ok(f.c(0))
    })?;

    let o = m.declare("op_conv_count", 0, "{h} -> {ok:N}");
    ops.push(("conv.count", o));
    let dd = *d;
    m.define(o, move |f| {
        let d = dd;
        let db = get_db(f, &d)?;
        let stmt = prep_or_fail(f, &d, db, COUNT_SQL)?;
        let n = one_int(f, &d, db, stmt, 0)?;
        lit(f, &rt, "{\"ok\":")?;
        oi64(f, &rt, n)?;
        lit(f, &rt, "}")?;
        Ok(f.c(0))
    })?;

    Ok(ops)
}
