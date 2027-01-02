module sem;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #655: the email step of a Maps job. One `enrich_email` request at a time goes to the running sidecar.
// The rows are the whole queue: 'pending' waits, 'running' is in flight, then found / not_found / retry_wait / failed.
// The engine keeps its own deadline per website, so a sidecar that stops answering cannot hold the job.
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/scraper/scraper_email.rul`.

region buf    "sem.buf"     0 u8  262144  export;
// SQLite out-parameters live apart from the statement text: one call cannot lease a region both ways.
region aux    "sem.aux"     1 u8  64      export;
region sbuf   "scr.buf"     2 u8  4194304 import;
region sstate "scr.state"   3 i64 512     import;
region sqnull "sqlitx.null" 4 u8  16      import;

ffi c_write  "libc.so.6" "write"         (i, ro, i) -> i64;
ffi c_clock  "libc.so.6" "clock_gettime" (i, mut)   -> i32;
ffi c_getenv "libc.so.6" "getenv"        (nul)      -> i64;
ffi c_strlen "libc.so.6" "strlen"        (i)        -> i64;
ffi c_memcpy "libc.so.6" "memcpy"        (mut, i, i) -> i64;

ffi sq_open    "libsqlite3.so.0" "sqlite3_open_v2"      (nul, mut, i, ro)    -> i32;
ffi sq_close   "libsqlite3.so.0" "sqlite3_close_v2"     (i)                  -> i32;
ffi sq_busy    "libsqlite3.so.0" "sqlite3_busy_timeout" (i, i)               -> i32;
ffi sq_prep    "libsqlite3.so.0" "sqlite3_prepare_v2"   (i, ro, i, mut, mut) -> i32;
ffi sq_btext   "libsqlite3.so.0" "sqlite3_bind_text"    (i, i, ro, i, i)     -> i32;
ffi sq_step    "libsqlite3.so.0" "sqlite3_step"         (i)                  -> i32;
ffi sq_ctext   "libsqlite3.so.0" "sqlite3_column_text"  (i, i)               -> i64;
ffi sq_cbytes  "libsqlite3.so.0" "sqlite3_column_bytes" (i, i)               -> i32;
ffi sq_fin     "libsqlite3.so.0" "sqlite3_finalize"     (i)                  -> i32;
ffi sq_changes "libsqlite3.so.0" "sqlite3_changes"      (i)                  -> i32;

const BUF_TOTAL = 262144;

// State words
const ST_ACTIVE = 0;
const ST_PID    = 8;
const ST_START  = 16;
const ST_IDLEN  = 24;
const ST_JLEN   = 32;

// Scratch
const A_DBPTR = 0;
const A_STMT  = 8;
const P_TS    = 96;
const P_ENVN  = 128;
const P_ENVV  = 192;
const P_NOW   = 256;
const P_DB    = 4096;
const P_SQL   = 8192;
const P_JOB   = 12288;
const P_ID    = 13312;
const P_REQ   = 16384;
const P_LINE  = 98304;

const ID_CAP     = 512;
const REQ_CAP    = 32768;
const LINE_CAP   = 65536;
const DEFAULT_MS = 45000;

const SQLITE_OK   = 0;
const SQLITE_ROW  = 100;
const SQLITE_OPEN_RW = 2;

data S_DB_SFX   str "/rsale.db";
data S_ENV      str "RSALE_EMAIL_SITE_TIMEOUT_MS";

data Q_BEGIN    str "BEGIN IMMEDIATE;";
data Q_COMMIT   str "COMMIT;";
data Q_ALIVE    str "SELECT 1 FROM google_maps_scrape_jobs WHERE id=?1 AND status='running';";
data Q_STOPPED  str "UPDATE google_maps_scrape_jobs SET status='interrupted',event_sequence=event_sequence+1,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?1 AND status='running';";
data Q_REARM    str "UPDATE google_maps_scrape_results SET enrichment_status='pending' WHERE job_id=?1 AND enrichment_status='running';";
data Q_RULE     str "UPDATE google_maps_scrape_results SET enrichment_status=CASE WHEN trim(COALESCE(website,''))<>'' AND trim(COALESCE(phone,''))='' AND inside_requested_area=1 THEN 'pending' ELSE 'not_found' END WHERE job_id=?1 AND enrichment_status='skipped' AND import_status='pending';";
data Q_NOSITE   str "UPDATE google_maps_scrape_results SET enrichment_status='not_found' WHERE job_id=?1 AND enrichment_status='pending' AND trim(COALESCE(website,''))='';";
data Q_NEXT     str "SELECT r.id, json_object('id','email:'||r.id,'command','enrich_email','payload',json_object('url',trim(COALESCE(r.website,'')),'siteDeadlineMs',30000)) FROM google_maps_scrape_results r JOIN google_maps_scrape_jobs j ON j.id=r.job_id WHERE r.job_id=?1 AND j.status='running' AND r.enrichment_status='pending' ORDER BY r.rowid LIMIT 1;";
data Q_CLAIM    str "UPDATE google_maps_scrape_results SET enrichment_status='running' WHERE id=?1;";
data Q_STAGE    str "UPDATE google_maps_scrape_jobs SET stage='email_enrichment',event_sequence=event_sequence+1,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?1 AND status='running' AND stage<>'email_enrichment';";
data Q_MATCH    str "SELECT 1 WHERE json_valid(?1) AND json_extract(?1,'$.id')='email:'||?2;";
data Q_APPLY    str "UPDATE google_maps_scrape_results SET enrichment_status=CASE WHEN json_extract(?1,'$.ok') AND json_extract(?1,'$.result.status')='found' AND trim(COALESCE(json_extract(?1,'$.result.email'),''))<>'' THEN 'found' WHEN json_extract(?1,'$.ok') THEN 'not_found' WHEN json_extract(?1,'$.error.retryable') THEN 'retry_wait' ELSE 'failed' END, email=CASE WHEN json_extract(?1,'$.ok') AND json_extract(?1,'$.result.status')='found' THEN trim(json_extract(?1,'$.result.email')) ELSE email END, normalized_email=CASE WHEN json_extract(?1,'$.ok') AND json_extract(?1,'$.result.status')='found' THEN lower(trim(json_extract(?1,'$.result.email'))) ELSE normalized_email END, last_error_kind=CASE WHEN json_extract(?1,'$.ok') THEN NULL ELSE json_extract(?1,'$.error.kind') END, last_error_message=CASE WHEN json_extract(?1,'$.ok') THEN NULL ELSE substr(json_extract(?1,'$.error.message'),1,300) END, last_seen_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?2 AND enrichment_status='running';";
data Q_GIVE_UP  str "UPDATE google_maps_scrape_results SET enrichment_status='retry_wait',last_error_kind='transient_network',last_error_message='email lookup did not answer in time' WHERE id=?1 AND enrichment_status='running';";
data Q_RELEASE  str "UPDATE google_maps_scrape_results SET enrichment_status='pending' WHERE id=?1 AND enrichment_status='running';";
data Q_BUMP     str "UPDATE google_maps_scrape_jobs SET event_sequence=event_sequence+1,version=version+1,updated_at=strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id=?1 AND status='running';";
data Q_NOW      str "SELECT strftime('%Y-%m-%dT%H:%M:%SZ','now');";
data Q_FINALIZE str "UPDATE google_maps_scrape_jobs SET status=CASE WHEN failed_units>0 AND processed_units=0 THEN 'failed' WHEN failed_units>0 OR EXISTS(SELECT 1 FROM google_maps_scrape_results WHERE job_id=?1 AND enrichment_status IN ('retry_wait','failed')) THEN 'partial' ELSE 'completed' END,completed_at=?2,updated_at=?2,event_sequence=event_sequence+1,version=version+1 WHERE id=?1 AND status='running';";
data Q_REQUEUE  str "UPDATE google_maps_scrape_results SET enrichment_status='pending', import_status=CASE WHEN import_status='skipped_no_contact' THEN 'pending' ELSE import_status END, last_error_kind=NULL, last_error_message=NULL WHERE job_id=?1 AND (enrichment_status IN ('retry_wait','failed') OR (enrichment_status='skipped' AND trim(COALESCE(website,''))<>'' AND trim(COALESCE(phone,''))='' AND inside_requested_area=1));";

// ---------------- Helpers ----------------

func ensure() {
  if (region_len(buf) < BUF_TOTAL) { region_new(buf, BUF_TOTAL); }
  if (region_len(aux) < 64) { region_new(aux, 64); }
  return 0;
}

func b_st64(off, v) {
  let i = 0;
  while (i < 8) { buf[off + i] = (v >> (i * 8)) & 255; i += 1; }
  return 0;
}

func b_ld64(off) {
  let v = 0;
  let i = 0;
  while (i < 8) { v = v | (buf[off + i] << (i * 8)); i += 1; }
  return v;
}

func a_ld64(off) {
  let v = 0;
  let i = 0;
  while (i < 8) { v = v | (aux[off + i] << (i * 8)); i += 1; }
  return v;
}

func a_zero(off) {
  let i = 0;
  while (i < 8) { aux[off + i] = 0; i += 1; }
  return 0;
}

func put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) { buf[dst + i] = cd[soff + i]; i += 1; }
  buf[dst + slen] = 0;
  return slen;
}

func cpy_from_sbuf(dst, src, n) {
  let i = 0;
  while (i < n) { buf[dst + i] = sbuf[src + i]; i += 1; }
  buf[dst + n] = 0;
  return n;
}

func now_ms() {
  c_clock(1, @buf(P_TS, 16));
  return b_ld64(P_TS) * 1000 + b_ld64(P_TS + 8) / 1000000;
}

func limit_ms() {
  put_cd(P_ENVN, S_ENV.off, S_ENV.len);
  let ptr = c_getenv(@buf(P_ENVN, S_ENV.len + 1));
  if (ptr == 0) { return DEFAULT_MS; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > 9) { return DEFAULT_MS; }
  c_memcpy(@buf(P_ENVV, n), ptr, n);
  let v = 0;
  let i = 0;
  while (i < n) {
    let c = buf[P_ENVV + i];
    if (c < 48 || c > 57) { return DEFAULT_MS; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  if (v <= 0) { return DEFAULT_MS; }
  return v;
}

func db_open(busy_ms) {
  let n = sstate[3];
  if (n <= 0 || n > 3800) { return 0; }
  cpy_from_sbuf(P_DB, 0, n);
  let skip = 0;
  if (n > 0 && S_DB_SFX.len > 0 && cd[S_DB_SFX.off] == 47) {
    let last = buf[P_DB + n - 1];
    if (last == 47 || last == 92) { skip = 1; }
  }
  let i = skip;
  while (i < S_DB_SFX.len) { buf[P_DB + n + i - skip] = cd[S_DB_SFX.off + i]; i += 1; }
  let len = n + S_DB_SFX.len - skip;
  buf[P_DB + len] = 0;
  a_zero(A_DBPTR);
  let rc = sq_open(@buf(P_DB, len + 1), @aux(A_DBPTR, 8), SQLITE_OPEN_RW, @null);
  let db = a_ld64(A_DBPTR);
  if (rc != SQLITE_OK || db == 0) {
    if (db != 0) { sq_close(db); }
    return 0;
  }
  sq_busy(db, busy_ms);
  return db;
}

func prep(db, soff, slen) {
  put_cd(P_SQL, soff, slen);
  a_zero(A_STMT);
  if (sq_prep(db, @buf(P_SQL, slen), slen, @aux(A_STMT, 8), @sqnull(0, 0)) != SQLITE_OK) { return 0; }
  return a_ld64(A_STMT);
}

func bind(stmt, idx, off, len) {
  return sq_btext(stmt, idx, @buf(off, len), len, -1);
}

// Runs a statement whose only parameter is ?1; returns the number of changed rows.
func run1(db, stmt, off, len) {
  if (stmt == 0) { return 0; }
  bind(stmt, 1, off, len);
  sq_step(stmt);
  sq_fin(stmt);
  return sq_changes(db);
}

// Copies a text column into buf; 0 when empty or longer than `cap`.
func col(stmt, idx, dst, cap) {
  let n = sq_cbytes(stmt, idx);
  if (n <= 0 || n >= cap) { return 0; }
  let ptr = sq_ctext(stmt, idx);
  if (ptr == 0) { return 0; }
  c_memcpy(@buf(dst, n), ptr, n);
  return n;
}

func job_from_sbuf(jid_off, jid_len) {
  if (jid_len <= 0 || jid_len > 255) { return 0; }
  cpy_from_sbuf(P_JOB, jid_off, jid_len);
  return jid_len;
}

func child_is_ours() {
  if (b_ld64(ST_ACTIVE) != 1) { return 0; }
  if (sstate[5] != b_ld64(ST_PID)) { return 0; }
  return 1;
}

// ---------------- Exported entry points ----------------

func is_running(db, jl) {
  let stmt = prep(db, Q_ALIVE.off, Q_ALIVE.len);
  if (stmt == 0) { return 1; }
  bind(stmt, 1, P_JOB, jl);
  let rc = sq_step(stmt);
  sq_fin(stmt);
  if (rc == 101) { return 0; }
  return 1;
}

// Sends the next website to the sidecar. 1 = wait (a request is in flight, or the job left 'running' and must not
// be imported yet), 0 = nothing left for this job.
export func next(jid_off, jid_len) {
  ensure();
  b_st64(ST_ACTIVE, 0);
  let jl = job_from_sbuf(jid_off, jid_len);
  if (jl == 0) { return 0; }
  let db = db_open(5000);
  if (db == 0) { return 0; }
  if (is_running(db, jl) == 0) { sq_close(db); return 1; }
  run1(db, prep(db, Q_REARM.off, Q_REARM.len), P_JOB, jl);
  run1(db, prep(db, Q_RULE.off, Q_RULE.len), P_JOB, jl);
  run1(db, prep(db, Q_NOSITE.off, Q_NOSITE.len), P_JOB, jl);
  let idl = 0;
  let reql = 0;
  let stmt = prep(db, Q_NEXT.off, Q_NEXT.len);
  if (stmt != 0) {
    bind(stmt, 1, P_JOB, jl);
    if (sq_step(stmt) == SQLITE_ROW) {
      idl = col(stmt, 0, P_ID, ID_CAP);
      reql = col(stmt, 1, P_REQ, REQ_CAP);
    }
    sq_fin(stmt);
  }
  if (idl == 0 || reql == 0) { sq_close(db); return 0; }
  run1(db, prep(db, Q_CLAIM.off, Q_CLAIM.len), P_ID, idl);
  run1(db, prep(db, Q_STAGE.off, Q_STAGE.len), P_JOB, jl);
  sq_close(db);
  b_st64(ST_IDLEN, idl);
  b_st64(ST_JLEN, jl);
  b_st64(ST_PID, sstate[5]);
  b_st64(ST_START, now_ms());
  b_st64(ST_ACTIVE, 1);
  buf[P_REQ + reql] = 10;
  // A failed write means the sidecar is gone: its end of file or the deadline settles the row.
  c_write(sstate[6], @buf(P_REQ, reql + 1), reql + 1);
  return 1;
}

// A line from the sidecar. 1 = it answered the website in flight and the row is settled.
export func on_line(line_off, line_len) {
  ensure();
  if (child_is_ours() == 0) { return 0; }
  if (line_len <= 0 || line_len >= LINE_CAP) { return 0; }
  cpy_from_sbuf(P_LINE, line_off, line_len);
  let db = db_open(5000);
  if (db == 0) { return 0; }
  let idl = b_ld64(ST_IDLEN);
  let ours = 0;
  let stmt = prep(db, Q_MATCH.off, Q_MATCH.len);
  if (stmt != 0) {
    bind(stmt, 1, P_LINE, line_len);
    bind(stmt, 2, P_ID, idl);
    if (sq_step(stmt) == SQLITE_ROW) { ours = 1; }
    sq_fin(stmt);
  }
  if (ours == 0) { sq_close(db); return 0; }
  stmt = prep(db, Q_APPLY.off, Q_APPLY.len);
  if (stmt != 0) {
    bind(stmt, 1, P_LINE, line_len);
    bind(stmt, 2, P_ID, idl);
    sq_step(stmt);
    sq_fin(stmt);
  }
  run1(db, prep(db, Q_BUMP.off, Q_BUMP.len), P_JOB, b_ld64(ST_JLEN));
  sq_close(db);
  b_st64(ST_ACTIVE, 0);
  return 1;
}

func give_up() {
  b_st64(ST_ACTIVE, 0);
  let db = db_open(5000);
  if (db == 0) { return 1; }
  run1(db, prep(db, Q_GIVE_UP.off, Q_GIVE_UP.len), P_ID, b_ld64(ST_IDLEN));
  run1(db, prep(db, Q_BUMP.off, Q_BUMP.len), P_JOB, b_ld64(ST_JLEN));
  sq_close(db);
  return 1;
}

// 1 = the website in flight ran past its deadline and is now retry_wait; the caller restarts the sidecar.
export func expired() {
  ensure();
  if (child_is_ours() == 0) { return 0; }
  if (now_ms() - b_ld64(ST_START) <= limit_ms()) { return 0; }
  return give_up();
}

// The sidecar exited with a website in flight: same outcome as a deadline.
export func child_gone() {
  ensure();
  if (child_is_ours() == 0) { return 0; }
  return give_up();
}

// The sidecar is being stopped (pause, cancel, exit): the website in flight goes back to the queue.
export func release() {
  ensure();
  if (b_ld64(ST_ACTIVE) != 1) { return 0; }
  b_st64(ST_ACTIVE, 0);
  let db = db_open(200);
  if (db == 0) { return 0; }
  run1(db, prep(db, Q_RELEASE.off, Q_RELEASE.len), P_ID, b_ld64(ST_IDLEN));
  sq_close(db);
  return 0;
}

// No new sidecar could be started: the job must not stay 'running' with nobody working on it.
export func interrupt(jid_off, jid_len) {
  ensure();
  let jl = job_from_sbuf(jid_off, jid_len);
  if (jl == 0) { return 0; }
  let db = db_open(5000);
  if (db == 0) { return 0; }
  run1(db, prep(db, Q_STOPPED.off, Q_STOPPED.len), P_JOB, jl);
  sq_close(db);
  return 0;
}

// Writes the final status once (unit counters + email errors together) with version, event_sequence and updated_at.
export func finalize(jid_off, jid_len) {
  ensure();
  let jl = job_from_sbuf(jid_off, jid_len);
  if (jl == 0) { return 0; }
  let db = db_open(5000);
  if (db == 0) { return 0; }
  let tl = 0;
  let stmt = prep(db, Q_NOW.off, Q_NOW.len);
  if (stmt != 0) {
    if (sq_step(stmt) == SQLITE_ROW) { tl = col(stmt, 0, P_NOW, 64); }
    sq_fin(stmt);
  }
  if (tl > 0) {
    stmt = prep(db, Q_FINALIZE.off, Q_FINALIZE.len);
    if (stmt != 0) {
      bind(stmt, 1, P_JOB, jl);
      bind(stmt, 2, P_NOW, tl);
      sq_step(stmt);
      sq_fin(stmt);
    }
  }
  sq_close(db);
  return 0;
}

// "Retry email": errors and rows saved before this step existed. Returns how many rows were queued.
export func requeue(jid_off, jid_len) {
  ensure();
  let jl = job_from_sbuf(jid_off, jid_len);
  if (jl == 0) { return 0; }
  let db = db_open(5000);
  if (db == 0) { return 0; }
  let n = run1(db, prep(db, Q_REQUEUE.off, Q_REQUEUE.len), P_JOB, jl);
  sq_close(db);
  return n;
}
