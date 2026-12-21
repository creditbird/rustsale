// RS #479 phase 2 (A1): rustsale.db side of the WhatsApp app-state sync (textually included at the end of wa_db_bridge).
// Three small tables are created lazily (CREATE TABLE IF NOT EXISTS, the same precedent as whatsapp_pushnames in wa_ingest.wl):
//   whatsapp_appstate_state(channel_account_id, collection, version, hash)         version + LTHash (128 B as hex text) of a collection
//   whatsapp_appstate_macs(channel_account_id, collection, index_mac, value_mac)   index MAC -> value MAC of the last SET (hex text)
//   whatsapp_appstate_owner(channel_account_id, owner)                             A2 (N1 of PR #518): the phone number the state belongs to
// The state is purged when the account is logged out / disconnected (db_logged_out, db_disconnect_account) and when the account id is linked to
// another number (db_ax_owner): a LTHash / MAC map of the old phone must never be matched against the new phone's patches.
// They live in rustsale.db (not in the session DB) so that the version, the hash, the MAC map and the CRM changes of one patch commit in ONE
// transaction: a patch that fails any check is rolled back as a whole and nothing of it is applied. The vendored session store has no such map.
// There is no blob bind in sqlitx, so every binary value is stored as lowercase hex text. Every value is bound; no JID / name byte is ever
// interpolated into SQL text.

data Q_AX_T1 str "CREATE TABLE IF NOT EXISTS whatsapp_appstate_state (channel_account_id INTEGER NOT NULL, collection TEXT NOT NULL, version INTEGER NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (channel_account_id, collection)) WITHOUT ROWID;";
data Q_AX_T2 str "CREATE TABLE IF NOT EXISTS whatsapp_appstate_macs (channel_account_id INTEGER NOT NULL, collection TEXT NOT NULL, index_mac TEXT NOT NULL, value_mac TEXT NOT NULL, PRIMARY KEY (channel_account_id, collection, index_mac)) WITHOUT ROWID;";
data Q_AX_T3 str "CREATE TABLE IF NOT EXISTS whatsapp_appstate_owner (channel_account_id INTEGER NOT NULL PRIMARY KEY, owner INTEGER NOT NULL);";
data Q_AX_OSEL str "SELECT owner FROM whatsapp_appstate_owner WHERE channel_account_id = ?1;";
data Q_AX_OUPS str "INSERT INTO whatsapp_appstate_owner (channel_account_id, owner) VALUES (?1, ?2) ON CONFLICT (channel_account_id) DO UPDATE SET owner = excluded.owner;";
data Q_AX_NST str "SELECT count(*) FROM whatsapp_appstate_state WHERE channel_account_id = ?1;";
data Q_AX_PGS str "DELETE FROM whatsapp_appstate_state WHERE channel_account_id = ?1;";
data Q_AX_PGM str "DELETE FROM whatsapp_appstate_macs WHERE channel_account_id = ?1;";
data Q_AX_PGO str "DELETE FROM whatsapp_appstate_owner WHERE channel_account_id = ?1;";
data Q_AX_SCLR str "DELETE FROM whatsapp_appstate_macs WHERE channel_account_id = ?1 AND collection = ?2;";
data Q_AX_SEL str "SELECT version, hash FROM whatsapp_appstate_state WHERE channel_account_id = ?1 AND collection = ?2;";
data Q_AX_UPS str "INSERT INTO whatsapp_appstate_state (channel_account_id, collection, version, hash) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (channel_account_id, collection) DO UPDATE SET version = excluded.version, hash = excluded.hash;";
data Q_AX_PRV str "SELECT value_mac FROM whatsapp_appstate_macs WHERE channel_account_id = ?1 AND collection = ?2 AND index_mac = ?3;";
data Q_AX_PUT str "INSERT INTO whatsapp_appstate_macs (channel_account_id, collection, index_mac, value_mac) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (channel_account_id, collection, index_mac) DO UPDATE SET value_mac = excluded.value_mac;";
data Q_AX_DEL str "DELETE FROM whatsapp_appstate_macs WHERE channel_account_id = ?1 AND collection = ?2 AND index_mac = ?3;";

// ---- apply (CRM side). ?1 account, ?2 chat jid (the conversation is also looked up through the LID -> phone mapping), ?3 flag, ?4 time (ms) / 0 ----
// A chat that is not in the CRM yet is left alone: app state never creates a conversation.
data Q_AX_MUTE str "UPDATE channel_conversations SET is_muted = ?3, muted_until = CASE WHEN ?3 != 0 AND ?4 > 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', ?4 / 1000.0, 'unixepoch') ELSE NULL END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND (external_thread_id = ?2 OR external_thread_id = (SELECT ltrim(m.phone_e164, '+') || '@s.whatsapp.net' FROM whatsapp_lid_pn_mappings m WHERE ?2 LIKE '%@lid' AND (m.lid = ?2 OR m.lid = substr(?2, 1, instr(?2, '@') - 1)) LIMIT 1)) AND (COALESCE(is_muted, 0) != ?3 OR (?3 != 0 AND ?4 > 0));";
data Q_AX_PIN str "UPDATE channel_conversations SET is_pinned = ?3, pinned_at = CASE WHEN ?3 != 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', CASE WHEN ?4 > 0 THEN ?4 / 1000.0 ELSE CAST(strftime('%s', 'now') AS REAL) END, 'unixepoch') ELSE NULL END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND (external_thread_id = ?2 OR external_thread_id = (SELECT ltrim(m.phone_e164, '+') || '@s.whatsapp.net' FROM whatsapp_lid_pn_mappings m WHERE ?2 LIKE '%@lid' AND (m.lid = ?2 OR m.lid = substr(?2, 1, instr(?2, '@') - 1)) LIMIT 1)) AND COALESCE(is_pinned, 0) != ?3;";
// archive: writes lowercase 'archived' / 'active' (RS #479; inbox filter + campaign routing in RS #521, "Lưu trữ" tab in RS #522).
data Q_AX_ARC str "UPDATE channel_conversations SET status = CASE WHEN ?3 != 0 THEN 'archived' ELSE 'active' END, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND (external_thread_id = ?2 OR external_thread_id = (SELECT ltrim(m.phone_e164, '+') || '@s.whatsapp.net' FROM whatsapp_lid_pn_mappings m WHERE ?2 LIKE '%@lid' AND (m.lid = ?2 OR m.lid = substr(?2, 1, instr(?2, '@') - 1)) LIMIT 1)) AND COALESCE(status, 'active') != CASE WHEN ?3 != 0 THEN 'archived' ELSE 'active' END;";
// contact: the address-book name only replaces a placeholder (empty, '+digits', 'Unknown (...)' or the bare id), never a real name
data Q_AX_CID str "UPDATE channel_identities SET display_name = TRIM(?3), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel = 'whatsapp' AND channel_account_id = ?1 AND external_id = substr(?2, 1, instr(?2, '@') - 1) AND ?2 LIKE '%@s.whatsapp.net' AND TRIM(?3) != '' AND (display_name IS NULL OR TRIM(display_name) = '' OR display_name LIKE '+%' OR display_name LIKE 'Unknown (%' OR display_name = external_id);";
data Q_AX_CCV str "UPDATE channel_conversations SET title = TRIM(?3), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE channel_account_id = ?1 AND kind = 'direct' AND external_thread_id = ?2 AND ?2 LIKE '%@s.whatsapp.net' AND TRIM(?3) != '' AND (title IS NULL OR TRIM(title) = '' OR title LIKE '+%' OR title LIKE 'Unknown (%' OR title = substr(?2, 1, instr(?2, '@') - 1));";
data Q_AX_CHG str "SELECT changes();";

func ax_hv(c) {
  if (c >= 48 && c <= 57) { return c - 48; }
  if (c >= 97 && c <= 102) { return c - 87; }
  if (c >= 65 && c <= 70) { return c - 55; }
  return -1;
}

// n raw bytes at src -> 2n lowercase hex chars at dst
func ax_hex_enc(dst, src, n) {
  let i = 0;
  while (i < n) {
    let b = mem[src + i];
    let h = b >> 4; let l = b & 15;
    mem[dst + 2 * i] = h < 10 ? 48 + h : 87 + h;
    mem[dst + 2 * i + 1] = l < 10 ? 48 + l : 87 + l;
    i += 1;
  }
  return 0;
}

// 2n hex chars at src -> n raw bytes at dst. 0 / -1 on a bad digit
func ax_hex_dec(dst, src, n) {
  let i = 0;
  while (i < n) {
    let h = ax_hv(mem[src + 2 * i]);
    let l = ax_hv(mem[src + 2 * i + 1]);
    if (h < 0 || l < 0) { return 0 - 1; }
    mem[dst + i] = (h << 4) | l;
    i += 1;
  }
  return 0;
}

func ax_tables() {
  if (exec_cd(Q_AX_T1.off, Q_AX_T1.len) < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_AX_T2.off, Q_AX_T2.len) < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_AX_T3.off, Q_AX_T3.len) < 0) { return WADB_ERR_SQL; }
  return 0;
}

// binds ?1 account and ?2 collection name (span in mem) on `slot`
func ax_bind2(slot, acc, name_sp) {
  let r = sqlitx::bind_int64(slot, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = bind_span(slot, 2, sp_off(name_sp), sp_len(name_sp)); }
  return r;
}

// binds the 32 raw bytes at `raw` as 64 hex chars on ?idx of `slot`
func ax_bind_mac(slot, idx, raw) {
  ax_hex_enc(AX_HEXB, raw, 32);
  let r = bind_span(slot, idx, AX_HEXB, 64);
  zero(AX_HEXB, 64);
  return r;
}

// reads version + LTHash of the collection: version (0 when there is no row; AX_H zeroed), <0 on error. The hash row must be 256 hex chars.
func ax_load(acc, name_sp) {
  zero(AX_H, 128);
  let r = prep_cd(Q_AX_SEL.off, Q_AX_SEL.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r < 0) { sqlitx::finalize(1); return r; }
  let ver = 0;
  let sr = sqlitx::step(1);
  if (sr == SQLITE_ROW) {
    ver = sqlitx::column_int64(1, 0);
    let hl = sqlitx::column_text(1, 1);
    if (hl == 256) {
      cpy_sqlb(AX_HEXB, hl);
      if (ax_hex_dec(AX_H, AX_HEXB, 128) < 0) { zero(AX_H, 128); r = WADB_ERR_SQL; }
      zero(AX_HEXB, 256);
    } else {
      if (hl > 0) { sqlb_wipe(hl); }
      r = WADB_ERR_SQL;
    }
  } else if (sr != SQLITE_DONE) { r = WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return ver;
}

// stored version of a collection (no transaction; the caller closes the database). 0 = never synced, <0 error.
export func db_ax_ver(acc, name_sp) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (ax_tables() < 0) { return WADB_ERR_SQL; }
  return ax_load(acc, name_sp);
}

// opens the write transaction of one patch and loads the stored version (returned) + LTHash (AX_H). <0 on error, nothing left open then.
export func db_ax_begin(acc, name_sp) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = ax_tables();
  if (r >= 0) { r = ax_load(acc, name_sp); }
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  return r;
}

// previous value MAC of the index MAC (32 raw bytes at idx) -> AX_PREV. 1 found / 0 none / <0 error
export func db_ax_prev(acc, name_sp, idx) {
  let r = prep_cd(Q_AX_PRV.off, Q_AX_PRV.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r >= 0) { r = ax_bind_mac(1, 3, idx); }
  if (r < 0) { sqlitx::finalize(1); return r; }
  let found = 0;
  let sr = sqlitx::step(1);
  if (sr == SQLITE_ROW) {
    let hl = sqlitx::column_text(1, 0);
    if (hl == 64) {
      cpy_sqlb(AX_HEXB, hl);
      if (ax_hex_dec(AX_PREV, AX_HEXB, 32) < 0) { r = WADB_ERR_SQL; } else { found = 1; }
      zero(AX_HEXB, 64);
    } else {
      if (hl > 0) { sqlb_wipe(hl); }
      r = WADB_ERR_SQL;
    }
  } else if (sr != SQLITE_DONE) { r = WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { return r; }
  return found;
}

// index MAC -> value MAC (both 32 raw bytes). 0 / <0
export func db_ax_put(acc, name_sp, idx, val) {
  let r = prep_cd(Q_AX_PUT.off, Q_AX_PUT.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r >= 0) { r = ax_bind_mac(1, 3, idx); }
  if (r >= 0) { r = ax_bind_mac(1, 4, val); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  return r;
}

export func db_ax_del(acc, name_sp, idx) {
  let r = prep_cd(Q_AX_DEL.off, Q_AX_DEL.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r >= 0) { r = ax_bind_mac(1, 3, idx); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  return r;
}

// ends the patch transaction. commit != 0: stores `version` + the LTHash at AX_H and COMMITs; otherwise (or on any failure) ROLLBACK. 0 / <0
export func db_ax_finish(acc, name_sp, version, commit) {
  if (commit == 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0; }
  let r = prep_cd(Q_AX_UPS.off, Q_AX_UPS.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r >= 0) { r = sqlitx::bind_int64(1, 3, version) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) {
    ax_hex_enc(AX_HEXB, AX_H, 128);
    r = bind_span(1, 4, AX_HEXB, 256);
    zero(AX_HEXB, 256);
  }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  r = exec_cd(Q_COMMIT.off, Q_COMMIT.len);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); }
  return r;
}

func ax_changes() {
  if (prep_cd(Q_AX_CHG.off, Q_AX_CHG.len, 2) < 0) { return 0; }
  let n = 0;
  if (sqlitx::step(2) == SQLITE_ROW) { n = sqlitx::column_int64(2, 0); }
  sqlitx::finalize(2);
  return n;
}

// runs the prepared UPDATE of slot 1 with ?1 account ?2 jid ?3 (flag AX_ACT+8, or name text when txt != 0) and optional ?4 time (AX_ACT+16 when has_ts != 0).
// Rows changed, 0 on any refusal (a CHECK or a missing column of an old schema only skips that one action: the patch itself stays valid).
func ax_run(acc, jid_sp, txt_sp, has_ts) {
  let flag = ld64le(AX_ACT + 8); let ts = ld64le(AX_ACT + 16);
  let r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL;
  if (r >= 0) { r = bind_span(1, 2, sp_off(jid_sp), sp_len(jid_sp)); }
  if (r >= 0 && txt_sp != 0) { r = bind_span(1, 3, sp_off(txt_sp), sp_len(txt_sp)); }
  if (r >= 0 && txt_sp == 0) { r = sqlitx::bind_int64(1, 3, flag) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0 && txt_sp == 0 && has_ts != 0) { r = sqlitx::bind_int64(1, 4, ts) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); return 0; }
  return ax_changes();
}

// applies the action described at AX_ACT (+0 kind 1 mute 2 pin 3 archive 4 contact, +8 flag, +16 ts ms, +24 jid span, +32 name span) inside the
// open patch transaction. Returns the rows changed (>= 0), or -1 when a statement cannot be PREPARED (old schema: a column / table is missing): the caller
// then rolls the whole patch back (N2) so that the action is not lost once the schema is migrated. A refused STEP (CHECK ...) only skips that action.
export func db_ax_apply(acc) {
  let kind = ld64le(AX_ACT);
  let jid = ld64le(AX_ACT + 24);
  let nm = ld64le(AX_ACT + 32);
  if (sp_len(jid) <= 0 || sp_len(jid) > 200) { return 0; }
  let ch = 0;
  if (kind == 1) {
    if (prep_cd(Q_AX_MUTE.off, Q_AX_MUTE.len, 1) < 0) { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); return 0 - 1; }
    ch = ax_run(acc, jid, 0, 1);
  } else if (kind == 2) {
    if (prep_cd(Q_AX_PIN.off, Q_AX_PIN.len, 1) < 0) { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); return 0 - 1; }
    ch = ax_run(acc, jid, 0, 1);
  } else if (kind == 3) {
    if (prep_cd(Q_AX_ARC.off, Q_AX_ARC.len, 1) < 0) { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); return 0 - 1; }
    ch = ax_run(acc, jid, 0, 0);
  } else if (kind == 4) {
    if (sp_len(nm) <= 0 || sp_len(nm) > 400) { return 0; }
    let bad = 0;
    if (prep_cd(Q_AX_CID.off, Q_AX_CID.len, 1) >= 0) { ch += ax_run(acc, jid, nm, 0); }
    else { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); bad = 1; }
    if (prep_cd(Q_AX_CCV.off, Q_AX_CCV.len, 1) >= 0) { ch += ax_run(acc, jid, nm, 0); }
    else { st64le(AX_NSKIP, ld64le(AX_NSKIP) + 1); bad = 1; }
    if (bad != 0) { return 0 - 1; }
  }
  return ch;
}

// ---------- A2: snapshot + owner ----------
// inside the open transaction of db_ax_begin: forgets every index -> value MAC of the collection (a snapshot is the WHOLE state, not a delta).
// Run before the records are applied; a later failure rolls it back together with everything else.
export func db_ax_snap_clear(acc, name_sp) {
  let r = prep_cd(Q_AX_SCLR.off, Q_AX_SCLR.len, 1);
  if (r >= 0) { r = ax_bind2(1, acc, name_sp); }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  return r;
}

// deletes the appstate rows of one account (state, MAC map, owner) with the statements of slot 3. Never fails the caller: a missing table /
// statement only means there is nothing to delete. Used inside the transaction of db_logged_out / db_disconnect_account and by db_ax_owner.
func ax_purge_rows(acc) {
  if (exec_cd(Q_AX_T1.off, Q_AX_T1.len) < 0) { return 0; }
  if (exec_cd(Q_AX_T2.off, Q_AX_T2.len) < 0) { return 0; }
  if (exec_cd(Q_AX_T3.off, Q_AX_T3.len) < 0) { return 0; }
  let n = 0;
  while (n < 3) {
    let d = Q_AX_PGS.off; let dl = Q_AX_PGS.len;
    if (n == 1) { d = Q_AX_PGM.off; dl = Q_AX_PGM.len; }
    else if (n == 2) { d = Q_AX_PGO.off; dl = Q_AX_PGO.len; }
    if (prep_cd(d, dl, 3) >= 0) {
      if (sqlitx::bind_int64(3, 1, acc) == SQLITE_OK) { sqlitx::step(3); }
      sqlitx::finalize(3);
    }
    n += 1;
  }
  return 0;
}

// Owner check, once per connection (before the first collection query): the appstate of `acc` belongs to the phone number `owner`. Same number
// as stored = nothing to do (0). No owner row (state of an A1 build, or never synced) or another number = the state + MAC map of the account are
// deleted (a fresh snapshot rebuilds them) and the owner stored (1; 2 = nothing was stored yet, only the owner recorded). < 0 = database error (nothing changed, the caller retries later).
export func db_ax_owner(acc, owner) {
  if (db_open() < 0) { return WADB_ERR_SQL; }
  if (exec_cd(Q_BEGIN.off, Q_BEGIN.len) < 0) { return WADB_ERR_SQL; }
  let r = ax_tables();
  let have = 0 - 1;
  if (r >= 0) { r = prep_cd(Q_AX_OSEL.off, Q_AX_OSEL.len, 1); }
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) {
    let sr = sqlitx::step(1);
    if (sr == SQLITE_ROW) { have = sqlitx::column_int64(1, 0); }
    else if (sr != SQLITE_DONE) { r = WADB_ERR_SQL; }
  }
  sqlitx::finalize(1);
  if (r >= 0 && have == owner) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return 0; }
  // anything stored for this account (state of another number, or of an A1 build with no owner row)? only then is it a "purge" worth a log line
  let had = 0;
  if (r >= 0) { r = prep_cd(Q_AX_NST.off, Q_AX_NST.len, 1); }
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0 && sqlitx::step(1) == SQLITE_ROW) { had = sqlitx::column_int64(1, 0); }
  sqlitx::finalize(1);
  if (r >= 0) { ax_purge_rows(acc); r = prep_cd(Q_AX_OUPS.off, Q_AX_OUPS.len, 1); }
  if (r >= 0) { r = sqlitx::bind_int64(1, 1, acc) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::bind_int64(1, 2, owner) == SQLITE_OK ? 0 : WADB_ERR_SQL; }
  if (r >= 0) { r = sqlitx::step(1) == SQLITE_DONE ? 0 : WADB_ERR_SQL; }
  sqlitx::finalize(1);
  if (r < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return r; }
  if (exec_cd(Q_COMMIT.off, Q_COMMIT.len) < 0) { exec_cd(Q_ROLLBACK.off, Q_ROLLBACK.len); return WADB_ERR_SQL; }
  return had > 0 ? 1 : 2;
}
