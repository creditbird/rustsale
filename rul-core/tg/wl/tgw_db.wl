module tgw_db_bridge;
cap STDIO|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #499 M4: stdout bridge of the pure-Rul Telegram worker (rsale-tg-worker). Slice A only writes NDJSON lines; the rustsale.db
// access (channel_accounts / telegram_sessions / messages ingest / outbox) is added here in slice B. This module NEVER creates tables
// (the schema is owned by rustsale-rul-worker).
region mem "tgm.mem" 0 u8 67108864 import;
region io "tgm.io" 1 u8 67108864 import;
region aux "tgm.aux" 2 u8 4096 import;

ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_access "libc.so.6" "access" (nul, i) -> i32;

include "tgw_prelude.wl";
const TGDB_ERR_IO = -10;

// ---- stdout NDJSON ----
// Writes mem[off..off+len) followed by '\n' (byte at off+len is overwritten). 0 ok / TGDB_ERR_IO.
export func emit_line(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return TGDB_ERR_IO; }
  mem[off + len] = 10;
  let tot = len + 1;
  let done = 0;
  while (done < tot) {
    let w = c_write(1, @mem(off + done, tot - done), tot - done);
    if (w <= 0) { return TGDB_ERR_IO; }
    done += w;
  }
  return 0;
}

// 1 when the NUL-terminated path at mem[off..off+len] exists.
export func fs_exists(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return 0; }
  mem[off + len] = 0;
  return c_access(@mem(off, len + 1), 0) == 0 ? 1 : 0;
}

// unlink the NUL-terminated path at mem[off..off+len]; 0 ok / -1.
export func fs_unlink(off, len) {
  if (len <= 0 || !range_ok(off, len + 1)) { return -1; }
  mem[off + len] = 0;
  return c_unlink(@mem(off, len + 1)) == 0 ? 0 : -1;
}
