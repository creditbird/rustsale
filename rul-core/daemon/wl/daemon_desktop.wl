module ddesk;
cap STDIO|NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #536: Unified Single-Owner rsale-daemon Desktop NDJSON Plane, Unix Socket (0600 + SO_PEERCRED),
// daemon.lock + Proxy Bridge Mode, Boot Auto-Start, and Safe local-api-clients.json Auto-Sync.
// Compiled via `bun rul-core/tg/tools/wlc.ts` -> `rul-core/daemon/daemon_desktop.rul` (100% Compact .rul, 0 Rust).

region jsrc  "json.src"     0 u8  4194304  import;
region jtape "json.tape"    1 i64 4194304  import;
region jstk  "json.stack"   2 i64 256      import;
region jout  "json.out"     3 u8  4194304  import;
region meta  "dch.meta"     4 i64 128      import;
region paths "dch.paths"    5 u8  49152    import;
region tx    "dch.tx"       6 u8  524288   import;
region rx    "dch.rx"       7 u8  11534336 import;
region ev    "dch.ev"       8 u8  262144   import;
region evm   "dch.ev_meta"  9 i64 512      import;
region buf   "ddesk.buf"   10 u8  3670016  export;
region pm    "dpool.meta"  11 i64 1024     import;
region pb    "dpool.buf"   12 u8  6553600  import;
region dsbuf "dstore.buf"  13 u8  4194304  import;
region dsaux "dstore.aux"  14 u8  16384    import;
region pxy_buf "pxy.buf"   15 u8  32768    import;
region pxy_st  "pxy.st"    16 i64 256      import;
region sv_cfg  "sv.cfg"    17 u8  16384    import;
region sv_name "sv.name"   18 u8  256      import;
region sv_val  "sv.val"    19 u8  131072   import;
region sv_meta "sv.meta"   20 i64 64       import;
region agbuf "dagent.buf"  21 u8  458752   import;
region agaux "dagent.aux"  22 u8  4096     import;

import json::parse(1)              @jsrc,jtape,jstk;
import json::node_kind(1)          @jtape;
import json::node_off(1)           @jtape;
import json::node_len(1)           @jtape;
import json::obj_find_key(3)       @jsrc,jtape,jout;
import json::unescape_str(2)       @jsrc,jtape,jout;
import dch::stop_child(1)          @meta,paths;
import dch::ensure_worker(0)       @meta,paths,tx,rx;
import dch::drain_sidecar_events(1) @meta,paths,rx,ev,evm;
import dch::ensure_sidecar(1)      @meta,paths;
import dch::sidecar_call(3)        @meta,paths,tx,rx,ev,evm;
import dch::has_enabled_webhooks(0) @meta,paths;
import dpool::migrate_db(0)        @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::boot_pool(0)         @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::start_channel(1)     @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::stop_channel(1)      @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::channel_state(1)     @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::shutdown_all(0)      @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::drain_pool_slot(1)   @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::drain_eph_slot(1)    @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::get_pool_fd(1)       @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::get_eph_fd(1)        @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::tick_supervision(0)  @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::channel_call(3)      @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::smart_call(2)        @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::accounts_op_scope(1) @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::handle_accounts_rpc(2) @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dpool::refresh_email_bin_avail(0) @jsrc,jtape,jstk,jout,meta,paths,tx,rx,ev,evm,pm,pb,pxy_buf,pxy_st,sv_cfg,sv_name,sv_val,sv_meta;
import dstore::init(0)                  @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::startup_db_maint(1)      @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::run_gc(1)                @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::periodic_tick(0)         @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::shutdown_maintenance(0)  @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::rpc_summary(0)           @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::rpc_clear_cache(1)       @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dstore::rpc_set_limit(1)         @meta,paths,dsbuf,dsaux,jsrc,jtape,jstk,jout;
import dagent::run(2)                 @agbuf,meta,paths,agaux;

ffi c_open       "libc.so.6" "open"       (nul, i, i)          -> i32;
ffi c_close      "libc.so.6" "close"      (i)                  -> i32;
ffi c_read       "libc.so.6" "read"       (i, mut, i)          -> i64;
ffi c_write      "libc.so.6" "write"      (i, ro, i)           -> i64;
ffi c_flock      "libc.so.6" "flock"      (i, i)               -> i32;
ffi c_fchmod     "libc.so.6" "fchmod"     (i, i)               -> i32;
ffi c_chmod      "libc.so.6" "chmod"      (nul, i)             -> i32;
ffi c_umask      "libc.so.6" "umask"      (i)                  -> i32;
ffi c_unlink     "libc.so.6" "unlink"     (nul)                -> i32;
ffi c_link       "libc.so.6" "link"       (nul, nul)           -> i32;
ffi c_socket     "libc.so.6" "socket"     (i, i, i)            -> i32;
ffi c_bind       "libc.so.6" "bind"       (i, ro, i)           -> i32;
ffi c_listen     "libc.so.6" "listen"     (i, i)               -> i32;
ffi c_connect    "libc.so.6" "connect"    (i, ro, i)           -> i32;
ffi c_accept4    "libc.so.6" "accept4"    (i, i, i, i)         -> i32;
ffi c_getsockopt "libc.so.6" "getsockopt" (i, i, i, mut, mut)  -> i32;
ffi c_setsockopt "libc.so.6" "setsockopt" (i, i, i, ro, i)     -> i32;
ffi c_getsockname "libc.so.6" "getsockname" (i, mut, mut)      -> i32;
ffi c_geteuid    "libc.so.6" "geteuid"    ()                   -> i32;
ffi c_getpid     "libc.so.6" "getpid"     ()                   -> i32;
ffi c_poll       "libc.so.6" "poll"       (mut, i, i)          -> i32;
ffi c_waitpid    "libc.so.6" "waitpid"    (i, mut, i)          -> i32;
ffi c_access     "libc.so.6" "access"     (nul, i)             -> i32;
ffi c_statx       "libc.so.6" "statx"       (i, nul, i, i, mut)  -> i32;
ffi c_sigemptyset "libc.so.6" "sigemptyset" (mut)                -> i32;
ffi c_sigaddset   "libc.so.6" "sigaddset"   (mut, i)             -> i32;
ffi c_sigprocmask "libc.so.6" "sigprocmask" (i, ro, i)           -> i32;
ffi c_signalfd    "libc.so.6" "signalfd"    (i, ro, i)           -> i32;
ffi c_exit        "libc.so.6" "_exit"       (i)                  -> void;

// Buffer layout in ddesk.buf (3,670,016 bytes = 0x380000)
const BUF_TOTAL  = 3670016;
const D_STDIN_RX = 0;        // 0x000000 .. 0x108000 (1,081,344 B)
const D_UNIX_RX  = 1081344;  // 0x108000 .. 0x210000 (1,081,344 B)
const D_RX_CAP   = 1081344;
const D_LINE_MAX = 1048576;  // 1 MiB max line
const D_TX       = 2162688;  // 0x210000 .. 0x318000 (1,081,344 B)
const D_SYNC     = 3244032;  // 0x318000 .. 0x359000 (266,240 B)
const D_PATH1    = 3510272;  // 0x359000 .. 0x35D000 (16,384 B)
const D_PATH2    = 3526656;  // 0x35D000 .. 0x361000 (16,384 B)
const D_SOCKPATH = 3543040;  // 0x361000 .. 0x362000 (4,096 B)
const D_IDBUF    = 3547136;  // 0x362000 .. 0x363000 (4,096 B)
const D_SCR      = 3551232;  // 0x363000 .. 0x364000 (4,096 B)
const D_SA       = 3551232;  // sockaddr_un (112 B)
const D_UCRED    = 3551360;  // ucred (12 B)
const D_SOCKLEN  = 3551376;  // socklen_t (4 B)
const D_STATX    = 3551488;  // struct statx (256 B)
const D_EMPTY    = 3551872;  // "" NUL (8 B)
const D_SIGSET   = 3552000;  // sigset_t (128 B)
const D_SIGINFO  = 3552128;  // signalfd_siginfo (128 B)
const D_POLL     = 3555328;  // pollfd[64] (512 B)
const D_PMAP_P   = 3555840;  // 32 bytes: poll idx for pool slots 0..31 (255 = unused)
const D_PMAP_E   = 3555872;  // 8 bytes: poll idx for ephemeral slots 0..7 (255 = unused)
// #614: long-lived state. It must stay outside D_SCR, which stderr messages and setsockopt reuse as
// scratch: when the socket-path warning overwrote this slot, the daemon polled fd 1 as its signalfd.
const D_SIGFD    = 3555904;  // i64 signalfd fd (-1 if inactive)
const D_PROXY_B  = 3244032;  // 64 KiB proxy relay buffer (inside D_SYNC)
const PB_RESP_OFF = 5817600; // matches dpool::PB_RESP

// Linux constants
const SIG_BLOCK       = 0;
const SIGINT          = 2;
const SIGTERM         = 15;
const SFD_FLAGS       = 526336;  // SFD_NONBLOCK | SFD_CLOEXEC (0x80800)
const O_RDONLY_NF     = 655360;  // O_RDONLY | O_NOFOLLOW | O_CLOEXEC (0xA0000)
const O_LOCK_FLAGS    = 655426;  // O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW (0xA0042)
const O_TMP_FLAGS     = 655553;  // O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC (0xA00C1)
const AF_UNIX         = 1;
const SOCK_STREAM_CE  = 524289;  // SOCK_STREAM | SOCK_CLOEXEC (1 | 0x80000)
const SOCK_CLOEXEC    = 524288;
const SOL_SOCKET      = 1;
const SO_PEERCRED     = 17;
const AT_FDCWD        = -100;
const AT_NOFOLLOW     = 256;     // 0x100
const AT_EMPTY_PATH   = 4096;    // 0x1000
const STATX_MASK      = 513;     // STATX_TYPE | STATX_SIZE (0x201)
const S_IFMT          = 61440;   // 0xF000
const S_IFREG         = 32768;   // 0x8000
const S_IFDIR         = 16384;   // 0x4000

// Strings
data S_LOCK_SFX    str "/daemon.lock";
data S_SOCK_SFX    str "/daemon.sock";
data S_CLIENTS_SFX str "/local-api-clients.json";
data S_TMP_PFX     str "/.local-api-clients.tmp.";
data S_RSALE       str "rsale";
data S_OLD_V4      str "/rustsale-v4";
data S_OLD_CRM     str "/com.rustsale.crm";

data E_LOCK_OPEN   str "rsale-daemon: cannot open daemon.lock\n";
data E_LOCK_BUSY   str "rsale-daemon: another instance already holds daemon.lock\n";
data E_SOCK_LONG   str "rsale-daemon: warning: daemon.sock path exceeds 107 bytes, Unix socket disabled\n";
data E_PROXY_CONN  str "rsale-daemon: failed to connect to primary daemon.sock in proxy mode\n";

data K_ID          str "id";
data K_OP          str "op";
data K_ARGS        str "args";
data K_TARGET      str "target";
data K_CHANNEL     str "channel";
data K_OK          str "ok";
data K_ERR         str "err";

data T_WA          str "wa";
data T_ENGINE      str "engine";
data T_ZALO        str "zalo";
data T_TG          str "tg";
data T_EMAIL       str "email";
data T_DAEMON      str "daemon";

data OP_PING       str "ping";
data OP_DAEMON_PFX str "daemon.";
data OP_ACC_PFX    str "accounts.";
data OP_AGENT_PFX  str "agent.";
data M_AG_UNSUP    str "unsupported operation";
data M_AG_FAIL     str "agent request failed";
data M_AG_BIG      str "agent request too large";
data OP_D_INFO     str "daemon.info";
data OP_D_STATUS   str "daemon.channelStatus";
data OP_D_START    str "daemon.startChannel";
data OP_D_STOP     str "daemon.stopChannel";
data OP_STORAGE_PFX str "storage.";
data OP_S_SUMMARY  str "storage.summary";
data OP_S_CLEAR    str "storage.clearCache";
data OP_S_LIMIT    str "storage.setLimit";
data OP_WH_PFX     str "webhooks.";
data OP_WH_LIST    str "webhooks.list";
data OP_WH_CREATE  str "webhooks.create";
data OP_WH_UPDATE  str "webhooks.update";
data OP_WH_DELETE  str "webhooks.delete";
data OP_WH_TEST    str "webhooks.test";
data K_CLIENT_NAME str "clientName";
data J_CLIENT_DESK str "\"clientName\":\"desktop\"";
data M_WH_MISS     str "rsale-webhook-worker is missing (ENOENT)";

data J_NULL        str "null";
data J_ID_PFX      str "{\"id\":";
data J_OK_PONG     str ",\"ok\":\"pong\"}\n";
data J_ERR_PFX     str ",\"err\":{\"code\":";
data J_ERR_MSG     str ",\"message\":\"";
data J_ERR_END     str "\"}}\n";
data J_OK_PFX      str ",\"ok\":";
data J_ERR_RAW     str ",\"err\":";
data J_CLOSE_NL    str "}\n";

data M_BAD_REQ     str "invalid request";
data M_BAD_TGT     str "unsupported target";
data M_BAD_OP      str "unsupported operation";
data M_BAD_CH      str "invalid channel";
data M_WA_MISS     str "rsale-wa-worker is missing (ENOENT)";
data M_ZALO_MISS   str "rsale-zalo-worker is missing (ENOENT)";
data M_TG_MISS     str "rsale-tg-worker is missing (ENOENT)";
data M_EMAIL_MISS  str "rsale-email-worker is missing (ENOENT)";
data M_WA_STOP     str "rsale-wa-worker is stopped";
data M_ZALO_STOP   str "rsale-zalo-worker is stopped";
data M_TG_STOP     str "rsale-tg-worker is stopped";
data M_EMAIL_STOP  str "rsale-email-worker is stopped";
data M_CH_UNAVAIL  str "channel worker unavailable";
data M_BAD_ATT     str "invalid attemptId";
data M_LINE_LONG   str "NDJSON line exceeds 1 MiB limit";
data M_STORAGE_ERR str "storage operation failed";

data J_INFO_1      str ",\"ok\":{\"mode\":\"primary\",\"httpPort\":";
data J_INFO_2      str ",\"httpListening\":";
data J_INFO_3      str ",\"pid\":";
data J_INFO_4      str ",\"channels\":{\"worker\":\"";
data J_INFO_5      str "\",\"wa\":\"";
data J_INFO_6      str "\",\"zalo\":\"";
data J_INFO_7      str "\",\"tg\":\"";
data J_INFO_8      str "\"}}}\n";

data J_CH_OK_1     str ",\"ok\":{\"channel\":\"";
data J_CH_OK_2     str "\",\"state\":\"";
data J_CH_OK_3     str "\"}}\n";

data J_EV_ST_1     str "{\"event\":\"daemon-channel-state\",\"data\":{\"wa\":\"";
data J_EV_ST_2     str "\",\"zalo\":\"";
data J_EV_ST_3     str "\",\"tg\":\"";
data J_EV_ST_4     str "\",\"httpPort\":";
data J_EV_ST_5     str ",\"httpListening\":";
data J_EV_ST_6     str "}}\n";

data S_TRUE        str "true";
data S_FALSE       str "false";
data S_RUNNING     str "running";
data S_STOPPED     str "stopped";
data S_DEAD        str "dead";

// ---------------- small helpers ----------------

func st16le(off, v) {
  buf[off]     = v & 255;
  buf[off + 1] = (v >> 8) & 255;
  return 0;
}

func st32le(off, v) {
  buf[off]     = v & 255;
  buf[off + 1] = (v >> 8) & 255;
  buf[off + 2] = (v >> 16) & 255;
  buf[off + 3] = (v >> 24) & 255;
  return 0;
}

func st64le(off, v) {
  st32le(off, v);
  st32le(off + 4, v >> 32);
  return 0;
}

func ld16le(off) {
  return buf[off] | (buf[off + 1] << 8);
}

func ld32le(off) {
  return buf[off] | (buf[off + 1] << 8) | (buf[off + 2] << 16) | (buf[off + 3] << 24);
}

func ld64le(off) {
  let lo = ld32le(off);
  let hi = ld32le(off + 4);
  return lo | (hi << 32);
}

func jout_ld16le(off) {
  return jout[off] | (jout[off + 1] << 8);
}

func jout_ld32le(off) {
  return jout[off] | (jout[off + 1] << 8) | (jout[off + 2] << 16) | (jout[off + 3] << 24);
}

func jout_ld64le(off) {
  let lo = jout_ld32le(off);
  let hi = jout_ld32le(off + 4);
  return lo | (hi << 32);
}

func put_cd(dst, soff, slen) {
  let i = 0;
  while (i < slen) {
    buf[dst + i] = cd[soff + i];
    i += 1;
  }
  return dst + slen;
}

func put_buf(dst, src, n) {
  let i = 0;
  while (i < n) {
    buf[dst + i] = buf[src + i];
    i += 1;
  }
  return dst + n;
}

func put_paths(dst, poff, n) {
  let i = 0;
  while (i < n) {
    buf[dst + i] = paths[poff + i];
    i += 1;
  }
  return dst + n;
}

func put_i64(dst, v) {
  let p = dst;
  if (v < 0) {
    buf[p] = 45;
    p += 1;
    v = 0 - v;
  }
  if (v == 0) {
    buf[p] = 48;
    return p + 1;
  }
  let start = p;
  while (v > 0) {
    buf[p] = 48 + (v % 10);
    p += 1;
    v = v / 10;
  }
  let l = start;
  let r = p - 1;
  while (l < r) {
    let t = buf[l];
    buf[l] = buf[r];
    buf[r] = t;
    l += 1;
    r -= 1;
  }
  return p;
}

func write_all_fd(fd, off, len) {
  let sent = 0;
  while (sent < len) {
    let n = c_write(fd, @buf(off + sent, len - sent), len - sent);
    if (n <= 0) { return -1; }
    sent += n;
  }
  return 0;
}

func write_stderr_cd(soff, slen) {
  put_cd(D_SCR + 1024, soff, slen);
  write_all_fd(2, D_SCR + 1024, slen);
  return 0;
}

func sleep_ms(ms) {
  c_poll(@buf(D_POLL, 8), 0, ms);
  return 0;
}

func jout_eq_cd(len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (jout[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func tx_eq_cd(len, soff, slen) {
  if (len != slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (tx[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func tx_starts_cd(len, soff, slen) {
  if (len < slen) { return 0; }
  let i = 0;
  while (i < slen) {
    if (tx[i] != cd[soff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func find_key(node, soff, slen) {
  let i = 0;
  while (i < slen) {
    jout[i] = cd[soff + i];
    i += 1;
  }
  return json::obj_find_key(node, 0, slen);
}

func ensure_jsrc(need) {
  let cur = region_len(jsrc);
  if (cur < need) {
    let diff = need - cur;
    if (diff < 65536) { diff = 65536; }
    region_grow(jsrc, diff);
  }
  return 0;
}

func emit_to_desktop_tx(len) {
  if (meta[104] == 1) {
    write_all_fd(1, D_TX, len);
  }
  let ufd = meta[124];
  if (ufd >= 0) {
    if (write_all_fd(ufd, D_TX, len) < 0) {
      meta[110] = 1;
    }
  }
  return 0;
}

// ---------------- channel state helpers ----------------

// Returns: 0 = stopped, 1 = running, 2 = dead
func probe_channel_state(slot) {
  if (slot == 0) {
    let pid0 = meta[0];
    if (pid0 > 0) {
      let wr0 = c_waitpid(pid0, @null, 1);
      if (wr0 == 0) { return 1; }
      dch::stop_child(0);
    }
    return 0;
  }
  if (slot == 1) { return dpool::channel_state(1); }
  if (slot == 2) { return dpool::channel_state(2); }
  return dpool::channel_state(3);
}

func put_state_str(p, st) {
  if (st == 1) { return put_cd(p, S_RUNNING.off, S_RUNNING.len); }
  if (st == 2) { return put_cd(p, S_DEAD.off, S_DEAD.len); }
  return put_cd(p, S_STOPPED.off, S_STOPPED.len);
}

func format_channel_state_event() {
  let swa = probe_channel_state(1);
  let szl = probe_channel_state(2);
  let stg = probe_channel_state(7);
  meta[116] = swa;
  meta[117] = szl;
  meta[118] = stg;
  let p = D_TX;
  p = put_cd(p, J_EV_ST_1.off, J_EV_ST_1.len);
  p = put_state_str(p, swa);
  p = put_cd(p, J_EV_ST_2.off, J_EV_ST_2.len);
  p = put_state_str(p, szl);
  p = put_cd(p, J_EV_ST_3.off, J_EV_ST_3.len);
  p = put_state_str(p, stg);
  p = put_cd(p, J_EV_ST_4.off, J_EV_ST_4.len);
  p = put_i64(p, meta[106]);
  p = put_cd(p, J_EV_ST_5.off, J_EV_ST_5.len);
  if (meta[105] == 1) { p = put_cd(p, S_TRUE.off, S_TRUE.len); }
  else { p = put_cd(p, S_FALSE.off, S_FALSE.len); }
  p = put_cd(p, J_EV_ST_6.off, J_EV_ST_6.len);
  return p - D_TX;
}

func emit_channel_state_all() {
  let len = format_channel_state_event();
  emit_to_desktop_tx(len);
  return 0;
}

func check_channel_state_changes() {
  let swa = probe_channel_state(1);
  let szl = probe_channel_state(2);
  let stg = probe_channel_state(7);
  if (swa != meta[116] || szl != meta[117] || stg != meta[118]) {
    emit_channel_state_all();
  }
  return 0;
}

// ---------------- init ----------------

export func init() {
  region_new(buf, BUF_TOTAL);
  dstore::init();
  st64le(D_SIGFD, -1);
  buf[D_EMPTY] = 0;
  meta[116] = -1;
  meta[117] = -1;
  meta[118] = -1;
  return 0;
}

// ---------------- 2a: daemon.lock + Proxy Bridge Mode ----------------

func build_sockaddr_un(path_off, plen) {
  let i = 0;
  while (i < 112) { buf[D_SA + i] = 0; i += 1; }
  st16le(D_SA, AF_UNIX);
  i = 0;
  while (i < plen) {
    buf[D_SA + 2 + i] = buf[path_off + i];
    i += 1;
  }
  buf[D_SA + 2 + plen] = 0;
  return 2 + plen + 1;
}

func run_proxy_bridge(dd_len) {
  let p = put_paths(D_PATH1, 0, dd_len);
  p = put_cd(p, S_SOCK_SFX.off, S_SOCK_SFX.len);
  buf[p] = 0;
  let slen = p - D_PATH1;
  if (slen > 107) {
    write_stderr_cd(E_SOCK_LONG.off, E_SOCK_LONG.len);
    c_exit(1);
  }
  let addrlen = build_sockaddr_un(D_PATH1, slen);

  // Retry up to ~2 seconds (40 x 50ms) in case primary just acquired lock and is binding daemon.sock.
  let sfd = -1;
  let tries = 0;
  while (tries < 40) {
    let fd = c_socket(AF_UNIX, SOCK_STREAM_CE, 0);
    if (fd >= 0) {
      if (c_connect(fd, @buf(D_SA, addrlen), addrlen) == 0) {
        sfd = fd;
        break;
      }
      c_close(fd);
    }
    sleep_ms(50);
    tries += 1;
  }
  if (sfd < 0) {
    write_stderr_cd(E_PROXY_CONN.off, E_PROXY_CONN.len);
    c_exit(1);
  }

  // Bidirectional poll() relay: stdin(0) <-> sfd, sfd <-> stdout(1).
  while (1) {
    st32le(D_POLL + 0, 0);    st16le(D_POLL + 4, 1); st16le(D_POLL + 6, 0);
    st32le(D_POLL + 8, sfd);  st16le(D_POLL + 12, 1); st16le(D_POLL + 14, 0);
    let rc = c_poll(@buf(D_POLL, 16), 2, 1000);
    if (rc < 0) { continue; }
    if (rc == 0) { continue; }
    let r0 = ld16le(D_POLL + 6);
    let r1 = ld16le(D_POLL + 14);
    if ((r0 & 25) != 0) {
      let n = c_read(0, @buf(D_PROXY_B, 65536), 65536);
      if (n <= 0) {
        c_close(sfd);
        c_exit(0);
      }
      if (write_all_fd(sfd, D_PROXY_B, n) < 0) {
        c_close(sfd);
        c_exit(1);
      }
    }
    if ((r1 & 25) != 0) {
      let n2 = c_read(sfd, @buf(D_PROXY_B, 65536), 65536);
      if (n2 <= 0) {
        c_close(sfd);
        c_exit(1);
      }
      if (write_all_fd(1, D_PROXY_B, n2) < 0) {
        c_close(sfd);
        c_exit(0);
      }
    }
  }
  return 0;
}

export func acquire_lock_or_proxy(dd_len, desktop_mode) {
  let p = put_paths(D_PATH1, 0, dd_len);
  p = put_cd(p, S_LOCK_SFX.off, S_LOCK_SFX.len);
  buf[p] = 0;
  let llen = p - D_PATH1;
  let lfd = c_open(@buf(D_PATH1, llen + 1), O_LOCK_FLAGS, 384);
  if (lfd < 0) {
    write_stderr_cd(E_LOCK_OPEN.off, E_LOCK_OPEN.len);
    c_exit(74);
  }
  c_fchmod(lfd, 384);
  let frc = c_flock(lfd, 6);
  if (frc != 0) {
    c_close(lfd);
    if (desktop_mode == 1) {
      run_proxy_bridge(dd_len);
      c_exit(1);
    }
    write_stderr_cd(E_LOCK_BUSY.off, E_LOCK_BUSY.len);
    c_exit(75);
  }
  meta[115] = lfd;
  meta[104] = desktop_mode;
  return 0;
}

// ---------------- 2a: Unix Socket Setup (0600 + SO_PEERCRED) ----------------

export func setup_unix_socket(dd_len) {
  let p = put_paths(D_SOCKPATH, 0, dd_len);
  p = put_cd(p, S_SOCK_SFX.off, S_SOCK_SFX.len);
  buf[p] = 0;
  let slen = p - D_SOCKPATH;
  if (slen > 107) {
    write_stderr_cd(E_SOCK_LONG.off, E_SOCK_LONG.len);
    meta[107] = -1;
    meta[119] = 0;
    return -1;
  }
  c_unlink(@buf(D_SOCKPATH, slen + 1));
  let addrlen = build_sockaddr_un(D_SOCKPATH, slen);
  let old_umask = c_umask(63);
  let ufd = c_socket(AF_UNIX, SOCK_STREAM_CE, 0);
  if (ufd < 0) {
    c_umask(old_umask);
    meta[107] = -1;
    meta[119] = 0;
    return -1;
  }
  let brc = c_bind(ufd, @buf(D_SA, addrlen), addrlen);
  c_umask(old_umask);
  if (brc < 0) {
    c_close(ufd);
    meta[107] = -1;
    meta[119] = 0;
    return -1;
  }
  c_chmod(@buf(D_SOCKPATH, slen + 1), 384);
  if (c_listen(ufd, 8) < 0) {
    c_close(ufd);
    c_unlink(@buf(D_SOCKPATH, slen + 1));
    meta[107] = -1;
    meta[119] = 0;
    return -1;
  }
  meta[107] = ufd;
  meta[119] = slen;
  return ufd;
}

// ---------------- 2a: HTTP Loopback Bind & Accept (True OS FD, SOCK_CLOEXEC) ----------------

export func bind_http_loopback(port) {
  let fd = c_socket(2, SOCK_STREAM_CE, 0);
  if (fd < 0) {
    meta[105] = 0;
    meta[106] = 0;
    return -1;
  }
  st32le(D_SCR + 1024, 1);
  c_setsockopt(fd, SOL_SOCKET, 2, @buf(D_SCR + 1024, 4), 4);
  let i = 0;
  while (i < 16) { buf[D_SA + i] = 0; i += 1; }
  st16le(D_SA, 2);
  buf[D_SA + 2] = (port >> 8) & 255;
  buf[D_SA + 3] = port & 255;
  buf[D_SA + 4] = 127;
  buf[D_SA + 7] = 1;
  if (c_bind(fd, @buf(D_SA, 16), 16) < 0) {
    c_close(fd);
    meta[105] = 0;
    meta[106] = 0;
    return -1;
  }
  if (c_listen(fd, 128) < 0) {
    c_close(fd);
    meta[105] = 0;
    meta[106] = 0;
    return -1;
  }
  jout[0] = 16; jout[1] = 0; jout[2] = 0; jout[3] = 0;
  if (c_getsockname(fd, @buf(D_SA, 16), @jout(0, 4)) == 0) {
    meta[106] = (buf[D_SA + 2] << 8) | buf[D_SA + 3];
  } else {
    meta[106] = port;
  }
  meta[105] = 1;
  return fd;
}

export func accept_http(http_fd) {
  if (http_fd < 0) { return -1; }
  return c_accept4(http_fd, 0, 0, SOCK_CLOEXEC);
}

// ---------------- 3a: Safe local-api-clients.json Auto-Sync ----------------

// Try to sync one candidate source -> D_PATH2 (dst_len).
// is_v4 == 1: <parent>/rustsale-v4/local-api-clients.json (verifies rustsale-v4 is a real dir, not a symlink).
// is_v4 == 0: <parent>/com.rustsale.crm/local-api-clients.json.
// Returns 1 if synced, 0 otherwise.
func try_sync_source(parent_len, is_v4, dd_len, dst_len) {
  let p = put_paths(D_PATH1, 0, parent_len);
  if (is_v4 == 1) { p = put_cd(p, S_OLD_V4.off, S_OLD_V4.len); }
  else { p = put_cd(p, S_OLD_CRM.off, S_OLD_CRM.len); }
  buf[p] = 0;
  let dlen = p - D_PATH1;
  let rc0 = c_statx(AT_FDCWD, @buf(D_PATH1, dlen + 1), AT_NOFOLLOW, STATX_MASK, @jout(0, 256));
  if (rc0 != 0) { return 0; }
  let dm = jout_ld16le(28) & S_IFMT;
  if (dm != S_IFDIR) { return 0; }
  p = put_cd(p, S_CLIENTS_SFX.off, S_CLIENTS_SFX.len);
  buf[p] = 0;
  let slen = p - D_PATH1;

  // Open O_RDONLY | O_NOFOLLOW | O_CLOEXEC
  let sfd = c_open(@buf(D_PATH1, slen + 1), O_RDONLY_NF, 0);
  if (sfd < 0) { return 0; }

  // fstat via arch-independent statx(fd, "", AT_EMPTY_PATH, STATX_TYPE|STATX_SIZE)
  let frc = c_statx(sfd, @buf(D_EMPTY, 1), AT_EMPTY_PATH, STATX_MASK, @jout(0, 256));
  if (frc != 0) { c_close(sfd); return 0; }
  let fmode = jout_ld16le(28) & S_IFMT;
  let fsize = jout_ld64le(40);
  if (fmode != S_IFREG || fsize < 1 || fsize > 262144) {
    c_close(sfd);
    return 0;
  }

  // Read up to 262145 bytes to verify size did not grow past 262144
  let got = 0;
  while (got < 262145) {
    let rn = c_read(sfd, @buf(D_SYNC + got, 262145 - got), 262145 - got);
    if (rn <= 0) { break; }
    got += rn;
  }
  c_close(sfd);
  if (got < 1 || got > 262144) { return 0; }

  // Validate JSON array (kind == 6)
  ensure_jsrc(got);
  let i = 0;
  while (i < got) {
    jsrc[i] = buf[D_SYNC + i];
    i += 1;
  }
  let prc = json::parse(got);
  if (prc <= 0) { return 0; }
  if (json::node_kind(0) != 6) { return 0; }

  // Atomic temp write: <dataDir>/.local-api-clients.tmp.<pid>.<attempt> with O_EXCL|O_NOFOLLOW 0600
  let pid = c_getpid();
  let tfd = -1;
  let tlen = 0;
  let att = 0;
  while (att < 8) {
    let tp = put_paths(D_PATH1, 0, dd_len);
    tp = put_cd(tp, S_TMP_PFX.off, S_TMP_PFX.len);
    tp = put_i64(tp, pid);
    buf[tp] = 46;
    tp += 1;
    tp = put_i64(tp, att);
    buf[tp] = 0;
    tlen = tp - D_PATH1;
    let fd = c_open(@buf(D_PATH1, tlen + 1), O_TMP_FLAGS, 384);
    if (fd >= 0) { tfd = fd; break; }
    att += 1;
  }
  if (tfd < 0) { return 0; }
  c_fchmod(tfd, 384);
  if (write_all_fd(tfd, D_SYNC, got) < 0) {
    c_close(tfd);
    c_unlink(@buf(D_PATH1, tlen + 1));
    return 0;
  }
  c_close(tfd);
  let lrc = c_link(@buf(D_PATH1, tlen + 1), @buf(D_PATH2, dst_len + 1));
  c_unlink(@buf(D_PATH1, tlen + 1));
  if (lrc != 0) {
    return 0;
  }
  return 1;
}

export func sync_local_api_clients(dd_len, clients_env_set) {
  if (clients_env_set != 0) { return 0; }
  if (dd_len < 7 || dd_len > 3800) { return 0; }

  // Find last '/' in dataDir (paths[0..dd_len])
  let slash = dd_len - 1;
  while (slash >= 0 && paths[slash] != 47) { slash -= 1; }
  if (slash <= 0) { return 0; }

  // Basename must be EXACTLY "rsale" (len 5)
  let base_len = dd_len - slash - 1;
  if (base_len != S_RSALE.len) { return 0; }
  let i = 0;
  while (i < S_RSALE.len) {
    if (paths[slash + 1 + i] != cd[S_RSALE.off + i]) { return 0; }
    i += 1;
  }

  // Build destination <dataDir>/local-api-clients.json in D_PATH2
  let dp = put_paths(D_PATH2, 0, dd_len);
  dp = put_cd(dp, S_CLIENTS_SFX.off, S_CLIENTS_SFX.len);
  buf[dp] = 0;
  let dst_len = dp - D_PATH2;

  // Target must NOT exist (lstat via statx AT_SYMLINK_NOFOLLOW; even empty [] or symlink -> never overwrite)
  if (c_statx(AT_FDCWD, @buf(D_PATH2, dst_len + 1), AT_NOFOLLOW, STATX_MASK, @jout(0, 256)) == 0) {
    return 0;
  }

  // Source 1: <parent>/rustsale-v4/local-api-clients.json (only when rustsale-v4 is not a symlink)
  if (try_sync_source(slash, 1, dd_len, dst_len) == 1) {
    return 1;
  }
  // Source 2: <parent>/com.rustsale.crm/local-api-clients.json
  if (try_sync_source(slash, 0, dd_len, dst_len) == 1) {
    return 1;
  }
  return 0;
}

// ---------------- Boot Auto-Start ----------------

func check_bin_xok(poff, plen) {
  if (plen <= 0 || plen > 3900) { return 0; }
  let p = put_paths(D_PATH1, poff, plen);
  buf[p] = 0;
  if (c_access(@buf(D_PATH1, plen + 1), 1) == 0) { return 1; }
  return 0;
}

func setup_signals() {
  if (ld64le(D_SIGFD) >= 0) { return 0; }
  let i = 0;
  while (i < 128) { buf[D_SIGSET + i] = 0; i += 1; }
  c_sigemptyset(@buf(D_SIGSET, 128));
  c_sigaddset(@buf(D_SIGSET, 128), SIGTERM);
  c_sigaddset(@buf(D_SIGSET, 128), SIGINT);
  if (c_sigprocmask(SIG_BLOCK, @buf(D_SIGSET, 128), 0) == 0) {
    let sfd = c_signalfd(-1, @buf(D_SIGSET, 128), SFD_FLAGS);
    if (sfd >= 0) {
      st64le(D_SIGFD, sfd);
    }
  }
  return 0;
}

export func boot_channels() {
  // RS #563: Install signalfd for graceful SIGTERM/SIGINT before spawning children
  setup_signals();

  // RS #563: Startup DB migrations & maintenance (local_path normalization, 1-time auto_vacuum=INCREMENTAL,
  // deltas prune, raw_payload_json expiry, WAL checkpoint + incremental_vacuum + optimize) BEFORE children spawn!
  if (meta[20] > 1) {
    dstore::startup_db_maint(meta[20]);
  }

  // RS #562: Run startup storage GC (scraper profiles, spool orphans/LRU, thumbs cap, secondary cache TTL)
  if (meta[20] > 1) {
    dstore::run_gc(meta[20]);
  }

  // Check actual executable availability of wa (8192), zalo (20480), media (36864), tg (40960), email (dpool.buf)
  meta[13]  = check_bin_xok(8192,  meta[22]);
  meta[55]  = check_bin_xok(20480, meta[54]);
  meta[95]  = check_bin_xok(36864, meta[94]);
  meta[103] = check_bin_xok(40960, meta[102]);
  meta[63]  = check_bin_xok(45056, meta[62]);
  dpool::refresh_email_bin_avail();

  // 1. Always start rsale-rul-worker first so base rustsale.db schema exists
  dch::ensure_worker();

  // 2. Run idempotent multi-account schema migration (channel_accounts + account_daily_counters)
  dpool::migrate_db();

  // 3. Boot dynamic account pool (MAX_ACTIVE_ACCOUNTS = 32) with legacy cold-boot compatibility
  dpool::boot_pool();

  // 4. RS #732: Auto-boot rsale-webhook-worker (slot 8) when any enabled webhook exists
  if (meta[63] == 1 && dch::has_enabled_webhooks() == 1) {
    dch::ensure_sidecar(8);
  }

  if (meta[104] == 1) {
    meta[108] = 0;
    meta[109] = 1;
    emit_channel_state_all();
  } else {
    meta[116] = probe_channel_state(1);
    meta[117] = probe_channel_state(2);
    meta[118] = probe_channel_state(7);
  }
  return 0;
}

// ---------------- 2b: Desktop NDJSON Reply Helpers ----------------

func send_reply_fd(reply_fd, len) {
  let rc = write_all_fd(reply_fd, D_TX, len);
  if (rc < 0 && reply_fd == meta[124]) {
    meta[110] = 1;
  }
  return rc;
}

func reply_err(reply_fd, id_len, code, msg_span) {
  let msg_off = (msg_span >> 32) & 4294967295;
  let msg_len = msg_span & 4294967295;
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  p = put_cd(p, J_ERR_PFX.off, J_ERR_PFX.len);
  p = put_i64(p, code);
  p = put_cd(p, J_ERR_MSG.off, J_ERR_MSG.len);
  p = put_cd(p, msg_off, msg_len);
  p = put_cd(p, J_ERR_END.off, J_ERR_END.len);
  return send_reply_fd(reply_fd, p - D_TX);
}

func sp(off, len) {
  return (off << 32) | (len & 4294967295);
}

func reply_pong(reply_fd, id_len) {
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  p = put_cd(p, J_OK_PONG.off, J_OK_PONG.len);
  return send_reply_fd(reply_fd, p - D_TX);
}

func reply_daemon_info(reply_fd, id_len) {
  let swk = probe_channel_state(0);
  let swa = probe_channel_state(1);
  let szl = probe_channel_state(2);
  let stg = probe_channel_state(7);
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  p = put_cd(p, J_INFO_1.off, J_INFO_1.len);
  p = put_i64(p, meta[106]);
  p = put_cd(p, J_INFO_2.off, J_INFO_2.len);
  if (meta[105] == 1) { p = put_cd(p, S_TRUE.off, S_TRUE.len); }
  else { p = put_cd(p, S_FALSE.off, S_FALSE.len); }
  p = put_cd(p, J_INFO_3.off, J_INFO_3.len);
  p = put_i64(p, c_getpid());
  p = put_cd(p, J_INFO_4.off, J_INFO_4.len);
  p = put_state_str(p, swk);
  p = put_cd(p, J_INFO_5.off, J_INFO_5.len);
  p = put_state_str(p, swa);
  p = put_cd(p, J_INFO_6.off, J_INFO_6.len);
  p = put_state_str(p, szl);
  p = put_cd(p, J_INFO_7.off, J_INFO_7.len);
  p = put_state_str(p, stg);
  p = put_cd(p, J_INFO_8.off, J_INFO_8.len);
  return send_reply_fd(reply_fd, p - D_TX);
}

func reply_dsbuf_storage(reply_fd, id_len, out_len) {
  if (out_len == -300) {
    return reply_err(reply_fd, id_len, -300, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }
  if (out_len <= 0 || out_len > 20480) {
    return reply_err(reply_fd, id_len, -105, sp(M_STORAGE_ERR.off, M_STORAGE_ERR.len));
  }
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  p = put_cd(p, J_OK_PFX.off, J_OK_PFX.len);
  let i = 0;
  while (i < out_len) {
    buf[p + i] = dsbuf[45056 + i];
    i += 1;
  }
  p += out_len;
  p = put_cd(p, J_CLOSE_NL.off, J_CLOSE_NL.len);
  return send_reply_fd(reply_fd, p - D_TX);
}

func reply_channel_ok(reply_fd, id_len, ch, running) {
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  p = put_cd(p, J_CH_OK_1.off, J_CH_OK_1.len);
  if (ch == 1) { p = put_cd(p, T_WA.off, T_WA.len); }
  else if (ch == 2) { p = put_cd(p, T_ZALO.off, T_ZALO.len); }
  else if (ch == 4) { p = put_cd(p, T_EMAIL.off, T_EMAIL.len); }
  else { p = put_cd(p, T_TG.off, T_TG.len); }
  p = put_cd(p, J_CH_OK_2.off, J_CH_OK_2.len);
  if (running == 1) { p = put_cd(p, S_RUNNING.off, S_RUNNING.len); }
  else { p = put_cd(p, S_STOPPED.off, S_STOPPED.len); }
  p = put_cd(p, J_CH_OK_3.off, J_CH_OK_3.len);
  return send_reply_fd(reply_fd, p - D_TX);
}

// Losslessly rewrite child reply in rx[0..rlen]: replace child's "id":<n> with caller's raw id,
// preserving ,"ok":... / ,"err":... byte-for-byte up to 1 MiB.
func rewrite_and_send_child_reply(reply_fd, id_len, rlen) {
  if (rlen <= 0 || rlen > D_LINE_MAX) {
    return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
  }
  // Fast path: {"id":<internalId>,...}
  let pos = 0;
  while (pos < rlen && (rx[pos] == 32 || rx[pos] == 9)) { pos += 1; }
  if (pos < rlen && rx[pos] == 123) {
    pos += 1;
    while (pos < rlen && (rx[pos] == 32 || rx[pos] == 9)) { pos += 1; }
    if (pos + 5 <= rlen && rx[pos] == 34 && rx[pos + 1] == 105 && rx[pos + 2] == 100 && rx[pos + 3] == 34 && rx[pos + 4] == 58) {
      pos += 5;
      while (pos < rlen && (rx[pos] == 32 || rx[pos] == 9)) { pos += 1; }
      if (pos < rlen && rx[pos] == 34) {
        pos += 1;
        while (pos < rlen) {
          if (rx[pos] == 92 && pos + 1 < rlen) { pos += 2; continue; }
          if (rx[pos] == 34) { pos += 1; break; }
          pos += 1;
        }
      } else {
        while (pos < rlen && rx[pos] != 44 && rx[pos] != 125) { pos += 1; }
      }
      if (pos < rlen && (rx[pos] == 44 || rx[pos] == 125)) {
        let tail = rlen - pos;
        if (6 + id_len + tail + 1 <= D_RX_CAP) {
          let p = D_TX;
          p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
          p = put_buf(p, D_IDBUF, id_len);
          let j = 0;
          while (j < tail) {
            buf[p + j] = rx[pos + j];
            j += 1;
          }
          p += tail;
          buf[p] = 10;
          p += 1;
          return send_reply_fd(reply_fd, p - D_TX);
        }
      }
    }
  }
  // Fallback: parse child JSON and copy raw "ok" or "err" slice
  ensure_jsrc(rlen);
  let i = 0;
  while (i < rlen) { jsrc[i] = rx[i]; i += 1; }
  if (json::parse(rlen) > 0 && json::node_kind(0) == 7) {
    let okn = find_key(0, K_OK.off, K_OK.len);
    let errn = find_key(0, K_ERR.off, K_ERR.len);
    let vn = okn >= 0 ? okn : errn;
    if (vn >= 0) {
      let vk = json::node_kind(vn);
      let vo = json::node_off(vn);
      let vl = json::node_len(vn);
      if (vk == 5) { vo -= 1; vl += 2; }
      if (16 + id_len + vl <= D_RX_CAP) {
        let p = D_TX;
        p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
        p = put_buf(p, D_IDBUF, id_len);
        if (okn >= 0) { p = put_cd(p, J_OK_PFX.off, J_OK_PFX.len); }
        else { p = put_cd(p, J_ERR_RAW.off, J_ERR_RAW.len); }
        let k = 0;
        while (k < vl) { buf[p + k] = jsrc[vo + k]; k += 1; }
        p += vl;
        p = put_cd(p, J_CLOSE_NL.off, J_CLOSE_NL.len);
        return send_reply_fd(reply_fd, p - D_TX);
      }
    }
  }
  return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
}

// ---------------- 2b: Desktop NDJSON Request Dispatcher ----------------

func handle_channel_ctl(reply_fd, id_len, args_node, is_start) {
  if (args_node < 0 || json::node_kind(args_node) != 7) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_CH.off, M_BAD_CH.len));
  }
  let cn = find_key(args_node, K_CHANNEL.off, K_CHANNEL.len);
  if (cn < 0 || json::node_kind(cn) != 5) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_CH.off, M_BAD_CH.len));
  }
  let cl = json::unescape_str(cn, 0);
  let ch = 0;
  if (jout_eq_cd(cl, T_WA.off, T_WA.len) == 1) { ch = 1; }
  else if (jout_eq_cd(cl, T_ZALO.off, T_ZALO.len) == 1) { ch = 2; }
  else if (jout_eq_cd(cl, T_TG.off, T_TG.len) == 1) { ch = 3; }
  else if (jout_eq_cd(cl, T_EMAIL.off, T_EMAIL.len) == 1) { ch = 4; }
  if (ch == 0) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_CH.off, M_BAD_CH.len));
  }

  if (is_start == 1) {
    if (ch == 4) {
      if (dpool::refresh_email_bin_avail() == 0) {
        return reply_err(reply_fd, id_len, -105, sp(M_EMAIL_MISS.off, M_EMAIL_MISS.len));
      }
      if (dpool::start_channel(4) != 1) {
        return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
      }
      return reply_channel_ok(reply_fd, id_len, 4, 1);
    }
    if (ch == 1) {
      meta[13] = check_bin_xok(8192, meta[22]);
      if (meta[13] == 0) {
        emit_channel_state_all();
        return reply_err(reply_fd, id_len, -105, sp(M_WA_MISS.off, M_WA_MISS.len));
      }
      if (dpool::start_channel(1) != 1) {
        emit_channel_state_all();
        return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
      }
      emit_channel_state_all();
      return reply_channel_ok(reply_fd, id_len, 1, 1);
    }
    if (ch == 2) {
      meta[55] = check_bin_xok(20480, meta[54]);
      if (meta[55] == 0) {
        emit_channel_state_all();
        return reply_err(reply_fd, id_len, -105, sp(M_ZALO_MISS.off, M_ZALO_MISS.len));
      }
      if (dpool::start_channel(2) != 1) {
        emit_channel_state_all();
        return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
      }
      emit_channel_state_all();
      return reply_channel_ok(reply_fd, id_len, 2, 1);
    }
    meta[103] = check_bin_xok(40960, meta[102]);
    if (meta[103] == 0) {
      emit_channel_state_all();
      return reply_err(reply_fd, id_len, -105, sp(M_TG_MISS.off, M_TG_MISS.len));
    }
    if (dpool::start_channel(3) != 1) {
      emit_channel_state_all();
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    emit_channel_state_all();
    return reply_channel_ok(reply_fd, id_len, 3, 1);
  }

  // stopChannel
  dpool::stop_channel(ch);
  emit_channel_state_all();
  return reply_channel_ok(reply_fd, id_len, ch, 0);
}

func reply_accounts_pb(reply_fd, id_len, http_st) {
  let rlen = pm[700];
  let rcode = pm[701];
  let p = D_TX;
  p = put_cd(p, J_ID_PFX.off, J_ID_PFX.len);
  p = put_buf(p, D_IDBUF, id_len);
  if (http_st == 200) {
    p = put_cd(p, J_OK_PFX.off, J_OK_PFX.len);
    let i = 0;
    while (i < rlen && p + 8 < D_TX + D_RX_CAP) {
      buf[p] = pb[PB_RESP_OFF + i];
      p += 1;
      i += 1;
    }
    p = put_cd(p, J_CLOSE_NL.off, J_CLOSE_NL.len);
  } else {
    p = put_cd(p, J_ERR_PFX.off, J_ERR_PFX.len);
    p = put_i64(p, rcode);
    p = put_cd(p, J_ERR_MSG.off, J_ERR_MSG.len);
    let i = 0;
    while (i < rlen && p + 16 < D_TX + D_RX_CAP) {
      let c = pb[PB_RESP_OFF + i];
      if (c == 34 || c == 92) { buf[p] = 92; p += 1; }
      buf[p] = c;
      p += 1;
      i += 1;
    }
    p = put_cd(p, J_ERR_END.off, J_ERR_END.len);
  }
  return send_reply_fd(reply_fd, p - D_TX);
}

// RS #600: agent.* from the desktop app, which is the local session (no scopes to check).
// daemon_agent.rul reads the request line at agbuf[393216] and writes the reply at agbuf[131072].
func agent_line(reply_fd, line_len, id_len) {
  if (line_len > 65536) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }
  let i = 0;
  while (i < line_len) {
    agbuf[393216 + i] = jsrc[i];
    i += 1;
  }
  let n = dagent::run(line_len, 1);
  if (n == -1) {
    return reply_err(reply_fd, id_len, -104, sp(M_AG_UNSUP.off, M_AG_UNSUP.len));
  }
  if (n == -3) {
    return reply_err(reply_fd, id_len, -100, sp(M_AG_BIG.off, M_AG_BIG.len));
  }
  if (n < 1) {
    return reply_err(reply_fd, id_len, -100, sp(M_AG_FAIL.off, M_AG_FAIL.len));
  }
  i = 0;
  while (i < n) {
    buf[D_TX + i] = agbuf[131072 + i];
    i += 1;
  }
  return send_reply_fd(reply_fd, n);
}

func handle_desktop_line(reply_fd, line_off, line_len) {
  // Default id = null
  put_cd(D_IDBUF, J_NULL.off, J_NULL.len);
  let id_len = J_NULL.len;

  if (line_len <= 0 || line_len > D_LINE_MAX) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }
  ensure_jsrc(line_len);
  let i = 0;
  while (i < line_len) {
    jsrc[i] = buf[line_off + i];
    i += 1;
  }
  if (json::parse(line_len) <= 0 || json::node_kind(0) != 7) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }

  // Extract raw JSON id (string with quotes, number, null, etc.)
  let idn = find_key(0, K_ID.off, K_ID.len);
  if (idn >= 0) {
    let ik = json::node_kind(idn);
    let io = json::node_off(idn);
    let il = json::node_len(idn);
    if (ik == 5) { io -= 1; il += 2; }
    if (il > 0 && il <= 4096) {
      let j = 0;
      while (j < il) { buf[D_IDBUF + j] = jsrc[io + j]; j += 1; }
      id_len = il;
    }
  }

  // Extract op
  let opn = find_key(0, K_OP.off, K_OP.len);
  if (opn < 0 || json::node_kind(opn) != 5) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }
  let op_len = json::unescape_str(opn, 0);
  if (op_len <= 0 || op_len > 200) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
  }
  i = 0;
  while (i < op_len) { tx[i] = jout[i]; i += 1; }

  // Extract optional target: 0=none, 1=wa/engine, 2=zalo, 3=tg, 4=daemon, 99=unknown
  let tgt = 0;
  let tn = find_key(0, K_TARGET.off, K_TARGET.len);
  if (tn >= 0) {
    if (json::node_kind(tn) != 5) {
      return reply_err(reply_fd, id_len, -104, sp(M_BAD_TGT.off, M_BAD_TGT.len));
    }
    let tl = json::unescape_str(tn, 0);
    if (jout_eq_cd(tl, T_WA.off, T_WA.len) == 1 || jout_eq_cd(tl, T_ENGINE.off, T_ENGINE.len) == 1) { tgt = 1; }
    else if (jout_eq_cd(tl, T_ZALO.off, T_ZALO.len) == 1) { tgt = 2; }
    else if (jout_eq_cd(tl, T_TG.off, T_TG.len) == 1) { tgt = 3; }
    else if (jout_eq_cd(tl, T_DAEMON.off, T_DAEMON.len) == 1) { tgt = 4; }
    else if (jout_eq_cd(tl, T_EMAIL.off, T_EMAIL.len) == 1) { tgt = 5; }
    else { tgt = 99; }
  }
  if (tgt == 99) {
    return reply_err(reply_fd, id_len, -104, sp(M_BAD_TGT.off, M_BAD_TGT.len));
  }

  let argsn = find_key(0, K_ARGS.off, K_ARGS.len);

  // Copy raw args object into tx[256..]
  let args_len = 0;
  if (argsn >= 0 && json::node_kind(argsn) == 7) {
    let ao = json::node_off(argsn);
    let al = json::node_len(argsn);
    if (al > 260000) {
      return reply_err(reply_fd, id_len, -100, sp(M_BAD_REQ.off, M_BAD_REQ.len));
    }
    i = 0;
    while (i < al) { tx[256 + i] = jsrc[ao + i]; i += 1; }
    args_len = al;
  }

  if (tx_starts_cd(op_len, OP_AGENT_PFX.off, OP_AGENT_PFX.len) == 1) {
    let agw = agent_line(reply_fd, line_len, id_len);
    check_channel_state_changes();
    return agw;
  }

  // Fast-path accounts.* management RPCs (target == daemon or omitted)
  if (tx_starts_cd(op_len, OP_ACC_PFX.off, OP_ACC_PFX.len) == 1) {
    let hrc = dpool::handle_accounts_rpc(op_len, args_len);
    let wrc = reply_accounts_pb(reply_fd, id_len, hrc);
    check_channel_state_changes();
    return wrc;
  }

  // RS #732: webhooks.* management RPCs (trusted local desktop session -> sidecar slot 8)
  if (tx_starts_cd(op_len, OP_WH_PFX.off, OP_WH_PFX.len) == 1) {
    let is_wh_create = tx_eq_cd(op_len, OP_WH_CREATE.off, OP_WH_CREATE.len);
    let is_wh_ok = is_wh_create;
    if (is_wh_ok == 0 && tx_eq_cd(op_len, OP_WH_LIST.off, OP_WH_LIST.len) == 1) { is_wh_ok = 1; }
    if (is_wh_ok == 0 && tx_eq_cd(op_len, OP_WH_UPDATE.off, OP_WH_UPDATE.len) == 1) { is_wh_ok = 1; }
    if (is_wh_ok == 0 && tx_eq_cd(op_len, OP_WH_DELETE.off, OP_WH_DELETE.len) == 1) { is_wh_ok = 1; }
    if (is_wh_ok == 0 && tx_eq_cd(op_len, OP_WH_TEST.off, OP_WH_TEST.len) == 1) { is_wh_ok = 1; }
    if (is_wh_ok == 0) {
      return reply_err(reply_fd, id_len, -104, sp(M_BAD_OP.off, M_BAD_OP.len));
    }
    if (meta[63] == 0) {
      meta[63] = check_bin_xok(45056, meta[62]);
    }
    if (meta[63] == 0) {
      return reply_err(reply_fd, id_len, -105, sp(M_WH_MISS.off, M_WH_MISS.len));
    }
    if (is_wh_create == 1 && (argsn < 0 || find_key(argsn, K_CLIENT_NAME.off, K_CLIENT_NAME.len) < 0)) {
      if (args_len < 2 || tx[256] != 123 || tx[256 + args_len - 1] != 125) {
        tx[256] = 123;
        let k = 0;
        while (k < J_CLIENT_DESK.len) { tx[257 + k] = cd[J_CLIENT_DESK.off + k]; k += 1; }
        tx[257 + J_CLIENT_DESK.len] = 125;
        args_len = J_CLIENT_DESK.len + 2;
      } else if (args_len + J_CLIENT_DESK.len + 2 <= 260000) {
        let has_field = 0;
        let scan = 1;
        while (scan < args_len - 1) {
          let chb = tx[256 + scan];
          if (chb != 32 && chb != 9 && chb != 10 && chb != 13) { has_field = 1; break; }
          scan += 1;
        }
        let wp = 256 + args_len - 1;
        if (has_field == 1) {
          tx[wp] = 44;
          wp += 1;
        }
        let k = 0;
        while (k < J_CLIENT_DESK.len) { tx[wp + k] = cd[J_CLIENT_DESK.off + k]; k += 1; }
        wp += J_CLIENT_DESK.len;
        tx[wp] = 125;
        args_len = (wp + 1) - 256;
      }
    }
    let wrlen = dch::sidecar_call(8, op_len, args_len);
    if (wrlen <= 0) {
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    return rewrite_and_send_child_reply(reply_fd, id_len, wrlen);
  }

  // Fast-path in-process daemon / storage / supervisor ping ops
  let is_ping = tx_eq_cd(op_len, OP_PING.off, OP_PING.len);
  let is_d_pfx = tx_starts_cd(op_len, OP_DAEMON_PFX.off, OP_DAEMON_PFX.len);
  let is_s_pfx = tx_starts_cd(op_len, OP_STORAGE_PFX.off, OP_STORAGE_PFX.len);
  if (tgt == 4 || (tgt == 0 && (is_ping == 1 || is_d_pfx == 1 || is_s_pfx == 1))) {
    if (is_ping == 1) {
      return reply_pong(reply_fd, id_len);
    }
    if (tx_eq_cd(op_len, OP_D_INFO.off, OP_D_INFO.len) == 1 || tx_eq_cd(op_len, OP_D_STATUS.off, OP_D_STATUS.len) == 1) {
      return reply_daemon_info(reply_fd, id_len);
    }
    if (tx_eq_cd(op_len, OP_D_START.off, OP_D_START.len) == 1) {
      return handle_channel_ctl(reply_fd, id_len, argsn, 1);
    }
    if (tx_eq_cd(op_len, OP_D_STOP.off, OP_D_STOP.len) == 1) {
      return handle_channel_ctl(reply_fd, id_len, argsn, 0);
    }
    if (tx_eq_cd(op_len, OP_S_SUMMARY.off, OP_S_SUMMARY.len) == 1) {
      let slen = dstore::rpc_summary();
      return reply_dsbuf_storage(reply_fd, id_len, slen);
    }
    if (tx_eq_cd(op_len, OP_S_CLEAR.off, OP_S_CLEAR.len) == 1) {
      let clen = dstore::rpc_clear_cache(argsn);
      return reply_dsbuf_storage(reply_fd, id_len, clen);
    }
    if (tx_eq_cd(op_len, OP_S_LIMIT.off, OP_S_LIMIT.len) == 1) {
      let llen = dstore::rpc_set_limit(argsn);
      return reply_dsbuf_storage(reply_fd, id_len, llen);
    }
    return reply_err(reply_fd, id_len, -104, sp(M_BAD_OP.off, M_BAD_OP.len));
  }

  // Dispatch to channel worker pool
  if (tgt == 1) {
    if (meta[13] == 0) { return reply_err(reply_fd, id_len, -105, sp(M_WA_MISS.off, M_WA_MISS.len)); }
    if (meta[112] == 1) { return reply_err(reply_fd, id_len, -105, sp(M_WA_STOP.off, M_WA_STOP.len)); }
    let rlen = dpool::channel_call(1, op_len, args_len);
    if (rlen == -100) {
      return reply_err(reply_fd, id_len, -100, sp(M_BAD_ATT.off, M_BAD_ATT.len));
    }
    if (rlen <= 0) {
      check_channel_state_changes();
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    let wrc = rewrite_and_send_child_reply(reply_fd, id_len, rlen);
    check_channel_state_changes();
    return wrc;
  }
  if (tgt == 2) {
    if (meta[55] == 0) { return reply_err(reply_fd, id_len, -105, sp(M_ZALO_MISS.off, M_ZALO_MISS.len)); }
    if (meta[113] == 1) { return reply_err(reply_fd, id_len, -105, sp(M_ZALO_STOP.off, M_ZALO_STOP.len)); }
    let rlen = dpool::channel_call(2, op_len, args_len);
    if (rlen == -100) {
      return reply_err(reply_fd, id_len, -100, sp(M_BAD_ATT.off, M_BAD_ATT.len));
    }
    if (rlen <= 0) {
      check_channel_state_changes();
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    let wrc = rewrite_and_send_child_reply(reply_fd, id_len, rlen);
    check_channel_state_changes();
    return wrc;
  }
  if (tgt == 3) {
    if (meta[103] == 0) { return reply_err(reply_fd, id_len, -105, sp(M_TG_MISS.off, M_TG_MISS.len)); }
    if (meta[114] == 1) { return reply_err(reply_fd, id_len, -105, sp(M_TG_STOP.off, M_TG_STOP.len)); }
    let rlen = dpool::channel_call(3, op_len, args_len);
    if (rlen == -100) {
      return reply_err(reply_fd, id_len, -100, sp(M_BAD_ATT.off, M_BAD_ATT.len));
    }
    if (rlen <= 0) {
      check_channel_state_changes();
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    let wrc = rewrite_and_send_child_reply(reply_fd, id_len, rlen);
    check_channel_state_changes();
    return wrc;
  }
  if (tgt == 5) {
    if (pm[651] == 0) { dpool::refresh_email_bin_avail(); }
    if (pm[651] == 0) { return reply_err(reply_fd, id_len, -105, sp(M_EMAIL_MISS.off, M_EMAIL_MISS.len)); }
    let rlen = dpool::channel_call(4, op_len, args_len);
    if (rlen <= 0) {
      return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
    }
    return rewrite_and_send_child_reply(reply_fd, id_len, rlen);
  }

  // tgt == 0 (no target): route via Smart RPC Router
  let rlen = dpool::smart_call(op_len, args_len);
  if (rlen == -100) {
    return reply_err(reply_fd, id_len, -100, sp(M_BAD_ATT.off, M_BAD_ATT.len));
  }
  if (rlen <= 0) {
    check_channel_state_changes();
    return reply_err(reply_fd, id_len, -105, sp(M_CH_UNAVAIL.off, M_CH_UNAVAIL.len));
  }
  let wrc = rewrite_and_send_child_reply(reply_fd, id_len, rlen);
  check_channel_state_changes();
  return wrc;
}

func is_blank(off, len) {
  let i = 0;
  while (i < len) {
    let c = buf[off + i];
    if (c != 32 && c != 9 && c != 13 && c != 10) { return 0; }
    i += 1;
  }
  return 1;
}

// Pump NDJSON from in_fd (0 for stdin or unix_client_fd), writing replies to reply_fd.
// is_unix == 0: stdin buffer; is_unix == 1: unix client buffer.
// Returns 0 on ok, -1 on EOF/error.
func pump_ndjson(in_fd, reply_fd, is_unix) {
  let rx_base = is_unix == 1 ? D_UNIX_RX : D_STDIN_RX;
  let fill_slot = is_unix == 1 ? 125 : 120;
  let over_slot = is_unix == 1 ? 127 : 126;
  let fill = meta[fill_slot];
  let over = meta[over_slot];
  let cap = D_RX_CAP - fill;
  if (cap > 65536) { cap = 65536; }
  if (cap <= 0) { fill = 0; over = 1; cap = 65536; }
  let n = c_read(in_fd, @buf(rx_base + fill, cap), cap);
  if (n <= 0) { return -1; }
  let end = fill + n;
  let start = 0;
  let i = fill;
  while (i < end) {
    if (buf[rx_base + i] == 10) {
      if (over == 1) {
        put_cd(D_IDBUF, J_NULL.off, J_NULL.len);
        reply_err(reply_fd, J_NULL.len, -100, sp(M_LINE_LONG.off, M_LINE_LONG.len));
        over = 0;
      } else {
        let llen = i - start;
        if (llen > 0 && buf[rx_base + start + llen - 1] == 13) { llen -= 1; }
        if (llen > D_LINE_MAX) {
          put_cd(D_IDBUF, J_NULL.off, J_NULL.len);
          reply_err(reply_fd, J_NULL.len, -100, sp(M_LINE_LONG.off, M_LINE_LONG.len));
        } else if (llen > 0 && is_blank(rx_base + start, llen) == 0) {
          handle_desktop_line(reply_fd, rx_base + start, llen);
        }
      }
      start = i + 1;
    }
    i += 1;
  }
  let rem = end - start;
  if (over == 1) { rem = 0; }
  else if (rem > D_LINE_MAX) { over = 1; rem = 0; }
  if (rem > 0 && start > 0) {
    let k = 0;
    while (k < rem) { buf[rx_base + k] = buf[rx_base + start + k]; k += 1; }
  }
  meta[fill_slot] = rem;
  meta[over_slot] = over;
  return 0;
}

// ---------------- Clean Shutdown (--desktop primary stdin EOF) ----------------

func shutdown_primary(http_fd) {
  // Stop every pool worker + ephemeral login + sidecar + worker cleanly (0 zombies)
  dpool::shutdown_all();
  dch::stop_child(8);
  dch::stop_child(7);
  dch::stop_child(6);
  dch::stop_child(5);
  dch::stop_child(4);
  dch::stop_child(3);
  dch::stop_child(2);
  dch::stop_child(1);
  dch::stop_child(0);

  // RS #563: Graceful shutdown DB maintenance (after all children closed their DB handles)
  dstore::shutdown_maintenance();

  let sfd = ld64le(D_SIGFD);
  if (sfd >= 0) { c_close(sfd); st64le(D_SIGFD, -1); }
  if (meta[124] >= 0) { c_close(meta[124]); meta[124] = -1; }
  if (meta[107] >= 0) { c_close(meta[107]); meta[107] = -1; }
  let slen = meta[119];
  if (slen > 0 && slen <= 107) {
    c_unlink(@buf(D_SOCKPATH, slen + 1));
    meta[119] = 0;
  }
  if (http_fd >= 0) { c_close(http_fd); }
  c_exit(0);
  return 0;
}

// ---------------- Unix Client Accept with SO_PEERCRED ----------------

func accept_unix_client() {
  let ufd = meta[107];
  if (ufd < 0) { return 0; }
  let cfd = c_accept4(ufd, 0, 0, SOCK_CLOEXEC);
  if (cfd < 0) { return 0; }

  // Verify SO_PEERCRED: peer.uid == geteuid()
  jout[0] = 12; jout[1] = 0; jout[2] = 0; jout[3] = 0;
  let i = 0;
  while (i < 12) { buf[D_UCRED + i] = 0; i += 1; }
  let grc = c_getsockopt(cfd, SOL_SOCKET, SO_PEERCRED, @buf(D_UCRED, 12), @jout(0, 4));
  let ulen = jout_ld32le(0);
  let peer_uid = ld32le(D_UCRED + 4);
  let my_uid = c_geteuid() & 4294967295;
  if (grc != 0 || ulen != 12 || peer_uid != my_uid) {
    c_close(cfd);
    return 0;
  }

  // Replace any previous unix proxy client cleanly
  let old = meta[124];
  if (old >= 0) {
    c_close(old);
  }
  meta[124] = cfd;
  meta[125] = 0;
  meta[127] = 0;
  meta[110] = 0;
  if (meta[104] == 0) {
    meta[108] = cfd;
    meta[109] = cfd;
  }
  // Push initial channel state to newly attached client
  let len = format_channel_state_event();
  send_reply_fd(cfd, len);
  return 1;
}

// ---------------- Unified Multi-FD poll() Step ----------------

func add_poll(nfds, fd) {
  let off = D_POLL + (nfds * 8);
  st32le(off, fd);
  st16le(off + 4, 1);
  st16le(off + 6, 0);
  return nfds + 1;
}

// Polls HTTP listen fd, Unix listen fd, desktop stdin, unix client fd, and all alive channel worker stdouts.
// Returns 1 if http_fd is ready for SysAccept, 0 otherwise.
export func poll_and_step(http_fd, wait_ms) {
  // RS #562: Periodic storage GC (default every 24h, configurable via RSALE_GC_INTERVAL_SEC)
  dstore::periodic_tick();

  // Close broken unix client before polling
  if (meta[110] == 1 && meta[124] >= 0) {
    c_close(meta[124]);
    meta[124] = -1;
    meta[125] = 0;
    meta[127] = 0;
    meta[110] = 0;
    if (meta[104] == 0) { meta[108] = -1; meta[109] = -1; }
  }

  // Reap exited pool/ephemeral slots & trigger due backoff recoveries
  let any_rec = dpool::tick_supervision();
  if (any_rec == 1 && wait_ms > 50) { wait_ms = 50; }

  let nfds = 0;
  let idx_sig  = -1;
  let idx_http = -1;
  let idx_ulsn = -1;
  let idx_st   = -1;
  let idx_ucli = -1;
  let idx_s3   = -1;
  let idx_s4   = -1;
  let idx_s5   = -1;
  let idx_s6   = -1;
  let idx_s8   = -1;

  let sigfd = ld64le(D_SIGFD);
  if (sigfd >= 0)     { idx_sig  = nfds; nfds = add_poll(nfds, sigfd); }
  if (http_fd >= 0)   { idx_http = nfds; nfds = add_poll(nfds, http_fd); }
  if (meta[107] >= 0) { idx_ulsn = nfds; nfds = add_poll(nfds, meta[107]); }
  if (meta[104] == 1) { idx_st   = nfds; nfds = add_poll(nfds, 0); }
  if (meta[124] >= 0) { idx_ucli = nfds; nfds = add_poll(nfds, meta[124]); }
  if (meta[66] >= 0)  { idx_s3   = nfds; nfds = add_poll(nfds, meta[66]); }
  if (meta[74] >= 0)  { idx_s4   = nfds; nfds = add_poll(nfds, meta[74]); }
  if (meta[82] >= 0)  { idx_s5   = nfds; nfds = add_poll(nfds, meta[82]); }
  if (meta[90] >= 0)  { idx_s6   = nfds; nfds = add_poll(nfds, meta[90]); }
  if (meta[58] >= 0)  { idx_s8   = nfds; nfds = add_poll(nfds, meta[58]); }

  // Add all active pool slot stdouts (up to 32)
  let s = 0;
  while (s < 32) {
    let pfd = dpool::get_pool_fd(s);
    if (pfd >= 0 && nfds < 60) {
      buf[D_PMAP_P + s] = nfds;
      nfds = add_poll(nfds, pfd);
    } else {
      buf[D_PMAP_P + s] = 255;
    }
    s += 1;
  }

  // Add all active ephemeral login slot stdouts (up to 8)
  let e = 0;
  while (e < 8) {
    let efd = dpool::get_eph_fd(e);
    if (efd >= 0 && nfds < 60) {
      buf[D_PMAP_E + e] = nfds;
      nfds = add_poll(nfds, efd);
    } else {
      buf[D_PMAP_E + e] = 255;
    }
    e += 1;
  }

  if (nfds == 0) {
    sleep_ms(wait_ms > 0 ? wait_ms : 100);
    dpool::tick_supervision();
    check_channel_state_changes();
    return 0;
  }

  let rc = c_poll(@buf(D_POLL, nfds * 8), nfds, wait_ms);
  if (rc <= 0) {
    dpool::tick_supervision();
    check_channel_state_changes();
    return 0;
  }

  // 0. Graceful shutdown on SIGTERM / SIGINT (never runs SQLite in a signal handler!)
  if (idx_sig >= 0 && (ld16le(D_POLL + idx_sig * 8 + 6) & 1) != 0) {
    c_read(sigfd, @buf(D_SIGINFO, 128), 128);
    shutdown_primary(http_fd);
  }

  // 1. Drain live pool & ephemeral worker events immediately (<1ms)
  s = 0;
  while (s < 32) {
    let pi = buf[D_PMAP_P + s];
    if (pi != 255 && (ld16le(D_POLL + pi * 8 + 6) & 25) != 0) {
      dpool::drain_pool_slot(s);
    }
    s += 1;
  }
  e = 0;
  while (e < 8) {
    let ei = buf[D_PMAP_E + e];
    if (ei != 255 && (ld16le(D_POLL + ei * 8 + 6) & 25) != 0) {
      dpool::drain_eph_slot(e);
    }
    e += 1;
  }
  if (idx_s3 >= 0 && (ld16le(D_POLL + idx_s3 * 8 + 6) & 25) != 0) {
    dch::drain_sidecar_events(3);
  }
  if (idx_s4 >= 0 && (ld16le(D_POLL + idx_s4 * 8 + 6) & 25) != 0) {
    dch::drain_sidecar_events(4);
  }
  if (idx_s5 >= 0 && (ld16le(D_POLL + idx_s5 * 8 + 6) & 25) != 0) {
    dch::drain_sidecar_events(5);
  }
  if (idx_s6 >= 0 && (ld16le(D_POLL + idx_s6 * 8 + 6) & 25) != 0) {
    dch::drain_sidecar_events(6);
  }
  if (idx_s8 >= 0 && (ld16le(D_POLL + idx_s8 * 8 + 6) & 25) != 0) {
    dch::drain_sidecar_events(8);
  }

  // Detect any unexpected child exit, schedule backoff recovery, and push daemon-channel-state
  dpool::tick_supervision();
  check_channel_state_changes();

  // 2. Accept Unix proxy client if pending
  if (idx_ulsn >= 0 && (ld16le(D_POLL + idx_ulsn * 8 + 6) & 1) != 0) {
    accept_unix_client();
  }

  // 3. Handle desktop stdin in --desktop primary mode
  if (idx_st >= 0 && (ld16le(D_POLL + idx_st * 8 + 6) & 25) != 0) {
    if (pump_ndjson(0, 1, 0) < 0) {
      shutdown_primary(http_fd);
    }
  }

  // 4. Handle Unix proxy client NDJSON
  if (idx_ucli >= 0 && meta[124] >= 0 && (ld16le(D_POLL + idx_ucli * 8 + 6) & 25) != 0) {
    let ufd = meta[124];
    if (pump_ndjson(ufd, ufd, 1) < 0 || meta[110] == 1) {
      c_close(ufd);
      meta[124] = -1;
      meta[125] = 0;
      meta[127] = 0;
      meta[110] = 0;
      if (meta[104] == 0) { meta[108] = -1; meta[109] = -1; }
    }
  }

  // 5. Signal HTTP accept ready
  if (idx_http >= 0 && (ld16le(D_POLL + idx_http * 8 + 6) & 1) != 0) {
    return 1;
  }
  return 0;
}
