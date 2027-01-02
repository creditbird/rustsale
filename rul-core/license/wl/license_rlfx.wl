module license_rlfx;
cap NET|FS_READ|FS_WRITE|CLOCK|FFI|DIVERGE;

// RS #744 (Wave 3 Track 1): Pure-Rul RLFX v1 core for `librsale_license.{so,dylib,dll}`.
// Compiled by wlc.ts -> `rul-core/license/license_rlfx.rul`, linked with `license_rlfx_abi.rul`
// (thin C-ABI shim exporting `rsale_license_abi_version` & `rsale_license_call`).
// ZERO CAP_STDIO, ZERO SysExit, ZERO SysRead, ZERO SysWrite, ZERO _exit, ZERO fork, ZERO browser spawn.
// Supports:
//   - ping, worker.info, engine.info, license.info
//   - license.status, license.refresh, license.signOut, license.prepareUserWorkspace
//   - license.oauthBegin (and RLFX alias license.signInWithGoogle, no browser spawn)
//   - license.oauthAwait ({ wait_ms?: 0..5000 (default 100), session_id?: number })
//   - license.cancelGoogleSignIn
//   - license.shutdown (closes any active OAuth socket, wipes RAM & state file)

region b64_in "base64.in" 0 u8 67108864 import;
region b64_out "base64.out" 1 u8 67108864 import;
region j_src "json.src" 2 u8 4194304 import;
region j_tape "json.tape" 3 i64 4194304 import;
region j_stk "json.stack" 4 i64 256 import;
region j_out "json.out" 5 u8 4194304 import;
region tls_slots "tls.slots" 6 i64 256 import;
region tls_cipher "tls.cipher" 7 u8 1048576 import;
region tls_plain "tls.plain" 8 u8 1048576 import;
region tls_str "tls.str" 9 u8 8192 import;
region httpc_tx "httpc.tx" 10 u8 68157440 import;
region httpc_rx "httpc.rx" 11 u8 68157440 import;
region httpc_body "httpc.body" 12 u8 67108864 import;
region httpc_scratch "httpc.scratch" 13 u8 65536 import;
region httpc_meta "httpc.meta" 14 i64 64 import;
region sha_msg "sha256.msg" 15 u8 67108864 import;
region sha_key "sha256.key" 16 u8 65536 import;
region sha_out "sha256.out" 17 u8 4096 import;
region sha_st "sha256.state" 18 i64 256 import;
region sv_cfg "sv.cfg" 19 u8 16384 import;
region sv_name "sv.name" 20 u8 256 import;
region sv_val "sv.val" 21 u8 131072 import;
region sv_meta "sv.meta" 22 i64 64 import;
region lcfg "lic.cfg" 23 u8 32768 import;
region lstate "lic.state" 24 u8 655360 import;
region lio "lic.io" 25 u8 1048576 import;
region lmeta "lic.meta" 26 i64 256 import;
region rin "lrlfx.in" 27 u8 557056 export;
region rout "lrlfx.out" 28 u8 1048576 export;
region rmeta "lrlfx.meta" 29 i64 64 export;

import json::init(0) @j_src,j_tape,j_stk,j_out;
import json::parse(1) @j_src,j_tape,j_stk;
import json::node_kind(1) @j_tape;
import json::node_off(1) @j_tape;
import json::node_len(1) @j_tape;
import json::obj_find_key(3) @j_src,j_tape,j_out;
import json::read_i64(1) @j_src,j_tape;
import json::unescape_str(2) @j_src,j_tape,j_out;
import json::last_status(0) @j_tape;
import sv::init(0) @sv_cfg,sv_name,sv_val,sv_meta;
import sv::configure(3) @sv_cfg,sv_name,sv_val,sv_meta;
import lic::init(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::set_data_dir(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::dispatch_op(2) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::poll_tick(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::pop_event(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::shutdown(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::cleanup_call(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic::oauth_on_readable(0) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,tls_slots,tls_cipher,tls_plain,tls_str,httpc_tx,httpc_rx,httpc_body,httpc_scratch,httpc_meta,sha_msg,sha_key,sha_out,sha_st,sv_cfg,sv_name,sv_val,sv_meta,lcfg,lstate,lio,lmeta;
import lic_oauth::poll_listen(1) @b64_in,b64_out,j_src,j_tape,j_stk,j_out,sha_msg,sha_out,sha_st,lcfg,lstate,lio,lmeta;

ffi c_getenv "libc.so.6" "getenv" (nul) -> i64;
ffi c_strlen "libc.so.6" "strlen" (i) -> i64;
ffi c_memcpy "libc.so.6" "memcpy" (mut, i, i) -> i64;
ffi c_open "libc.so.6" "open" (nul, i, i) -> i32;
ffi c_read "libc.so.6" "read" (i, mut, i) -> i64;
ffi c_write "libc.so.6" "write" (i, ro, i) -> i64;
ffi c_close "libc.so.6" "close" (i) -> i32;
ffi c_fchmod "libc.so.6" "fchmod" (i, i) -> i32;
ffi c_rename "libc.so.6" "rename" (nul, nul) -> i32;
ffi c_unlink "libc.so.6" "unlink" (nul) -> i32;
ffi c_statx "libc.so.6" "statx" (i, nul, i, i, mut) -> i32;
ffi c_getpid "libc.so.6" "getpid" () -> i32;
ffi c_geteuid "libc.so.6" "geteuid" () -> i32;

// Env var names
data E_SS_RS str "RSALE_SECRET_STORE";
data E_SS_LG str "RUSTSALE_SECRET_STORE";
data E_SD_RS str "RSALE_SECRETS_DIR";
data E_SD_LG str "RUSTSALE_SECRETS_DIR";
data E_XDG_RT str "XDG_RUNTIME_DIR";
data E_TMPDIR str "TMPDIR";
data P_TMP_DEF str "/tmp";
data P_OAST_PFX str "/rsale-lic-oa-";
data P_OAST_SUF str ".st";
data P_OAST_TMP str ".tmp";

data V_KEYRING str "keyring";
data V_ENV str "env";
data V_FILE str "file";
data S_SECRETS_NAME str "secrets";

data K_ID str "id";
data K_OP str "op";
data K_ARGS str "args";
data K_NULL str "null";
data K_SECRET_STORE str "secret_store";
data K_SECRETS_DIR str "secrets_dir";
data K_WAIT_MS str "wait_ms";
data K_SESSION_ID str "session_id";

// Supported ops
data OP_PING str "ping";
data OP_WINFO str "worker.info";
data OP_EINFO str "engine.info";
data OP_LINFO str "license.info";
data OP_STATUS str "license.status";
data OP_REFRESH str "license.refresh";
data OP_SIGNOUT str "license.signOut";
data OP_PREP_WS str "license.prepareUserWorkspace";
data OP_OAUTH_BEGIN str "license.oauthBegin";
data OP_GOOGLE_IN str "license.signInWithGoogle";
data OP_OAUTH_AWAIT str "license.oauthAwait";
data OP_GOOGLE_CANC str "license.cancelGoogleSignIn";
data OP_SHUTDOWN str "license.shutdown";

// Response fragments
data R_ID_PFX str "{\"id\":";
data R_OK_PFX str ",\"ok\":";
data R_PONG str ",\"ok\":\"pong\"}\n";
data R_INFO str ",\"ok\":{\"name\":\"rsale-license-worker\",\"version\":\"0.1.0\",\"protocol\":1,\"pureRul\":true,\"rlfx\":true}}\n";
data R_SHUTDOWN str ",\"ok\":{\"shutdown\":true}}\n";
data R_ERR_1 str ",\"err\":{\"code\":";
data R_ERR_2 str ",\"message\":\"";
data R_ERR_3 str "\"}}\n";

data R_AW_IDLE str "{\"done\":true,\"pending\":false,\"status\":\"idle\"}";
data R_AW_TIMEOUT str "{\"done\":true,\"pending\":false,\"status\":\"timeout\",\"code\":\"LICENSE_OAUTH_TIMEOUT\"}";
data R_AW_PEND_1 str "{\"done\":false,\"pending\":true,\"status\":\"pending\",\"session_id\":";
data R_AW_COMP str "{\"done\":true,\"pending\":false,\"status\":\"completed\"}";
data R_AW_ERR str "{\"done\":true,\"pending\":false,\"status\":\"error\"}";

// Error messages
data ERR_INVAL str "invalid request";
data ERR_UNSUP str "unsupported op";
data ERR_BAD_ID str "id must be a number, string or null (max 128 bytes)";
data ERR_BDIR str "invalid or missing base_dir";
data ERR_SSTORE str "invalid secret_store (expected keyring, env, or file)";
data ERR_SDIR str "invalid secrets_dir";

// lrlfx.in layout (557056 B)
const IN_JSON = 0;         // 524288 B
const IN_BDIR = 524288;    // 4096 B
const IN_ID = 528384;      // 256 B
const IN_OP = 528640;      // 256 B
const IN_SDIR = 528896;    // 4096 B
const IN_SSTORE = 532992;  // 256 B
const IN_ENV = 533248;     // 256 B
const IN_NUM = 533504;     // 64 B
const IN_OAPATH = 533632;  // 4096 B
const IN_OATMP = 537728;   // 4096 B
const IN_OAREC = 541824;   // 256 B (128 B OAuth state record)

// lrlfx.out layout (1048576 B)
const OUT_RESP = 0;        // 1044480 B response + events
const OUT_STATX = 1044480; // 256 B statx buffer (distinct region from rin)
const OUT_OAREC = 1044736; // 256 B OAuth read/write buffer (distinct region from rin)

// lrlfx.meta layout (64 i64)
const RM_OUT_LEN = 0;
const RM_RESP_FLAGS = 1;
const RM_OPENED_OA = 2;
const RM_ID_LEN = 3;
const RM_OP_LEN = 4;
const RM_STORE = 5;
const RM_SDIR_LEN = 6;
const RM_BD_LEN = 7;

// Shared lic.io / lic.meta / lic.state constants
const IO_RESP = 524288;
const M_OUT_LEN = 70;
const M_ERR_CODE = 71;
const OA_ACTIVE = 160;
const OA_LISTEN_FD = 161;
const OA_CLIENT_FD = 162;
const OA_PORT = 163;
const OA_DEADLINE_MS = 164;
const OA_VERIFIER_LEN = 165;
const OA_SESSION_ID = 172;
const OA_LAST_RESULT = 173;
const ST_VERIFIER = 524288;

// Split into two 32-bit halves of 0x52534c4f41544831 ("RSLOATH1") so no 19-digit literal appears in source.
const OAST_MAGIC_HI = 1381190735;
const OAST_MAGIC_LO = 1096042545;
const OAST_SIZE = 128;

const J_NULL = 1;
const J_NUMBER = 4;
const J_STRING = 5;
const J_OBJECT = 7;

func mono_ms() {
  return sys_clock(1) / 1000000;
}

func out_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { rout[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func out_ap_in(dst, soff, slen) {
  let i = 0;
  while (i < slen) { rout[dst + i] = rin[soff + i]; i += 1; }
  return dst + slen;
}

func out_ap_i64(dst, val) {
  let p = dst;
  let v = val;
  if (v < 0) { rout[p] = 45; p += 1; v = 0 - v; }
  if (v == 0) { rout[p] = 48; return p + 1; }
  let cnt = 0;
  while (v > 0) {
    rin[IN_NUM + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    rout[p] = rin[IN_NUM + k];
    p += 1;
    k -= 1;
  }
  return p;
}

func in_ap_cd(dst, coff, clen) {
  let i = 0;
  while (i < clen) { rin[dst + i] = cd[coff + i]; i += 1; }
  return dst + clen;
}

func in_ap_u64(dst, val) {
  let p = dst;
  let v = val;
  if (v < 0) { v = 0 - v; }
  if (v == 0) { rin[p] = 48; return p + 1; }
  let cnt = 0;
  while (v > 0) {
    rin[IN_NUM + cnt] = 48 + (v % 10);
    cnt += 1;
    v = v / 10;
  }
  let k = cnt - 1;
  while (k >= 0) {
    rin[p] = rin[IN_NUM + k];
    p += 1;
    k -= 1;
  }
  return p;
}

func eq_in_cd(off, ln, coff, clen) {
  if (ln != clen) { return 0; }
  let i = 0;
  while (i < ln) {
    if (rin[off + i] != cd[coff + i]) { return 0; }
    i += 1;
  }
  return 1;
}

func getenv_to_in(koff, klen, doff, cap) {
  let i = 0;
  while (i < klen) { rin[IN_ENV + i] = cd[koff + i]; i += 1; }
  rin[IN_ENV + klen] = 0;
  let ptr = c_getenv(@rin(IN_ENV, klen + 1));
  if (ptr == 0) { return -1; }
  let n = c_strlen(ptr);
  if (n <= 0 || n > cap) { return -1; }
  c_memcpy(@rin(doff, n), ptr, n);
  return n;
}

func parse_backend_in(off, ln) {
  if (eq_in_cd(off, ln, V_KEYRING.off, V_KEYRING.len) == 1) { return 0; }
  if (eq_in_cd(off, ln, V_ENV.off, V_ENV.len) == 1) { return 1; }
  if (eq_in_cd(off, ln, V_FILE.off, V_FILE.len) == 1) { return 2; }
  return -1;
}

func find_key(obj_idx, koff, klen) {
  let i = 0;
  while (i < klen) { j_out[i] = cd[koff + i]; i += 1; }
  return json::obj_find_key(obj_idx, 0, klen);
}

func jsrc_zero(ln) {
  let i = 0;
  while (i < ln) { j_src[i] = 0; i += 1; }
  return 0;
}

func put_i64_outrec(off, v) {
  rout[OUT_OAREC + off] = v & 255;
  rout[OUT_OAREC + off + 1] = (v >> 8) & 255;
  rout[OUT_OAREC + off + 2] = (v >> 16) & 255;
  rout[OUT_OAREC + off + 3] = (v >> 24) & 255;
  rout[OUT_OAREC + off + 4] = (v >> 32) & 255;
  rout[OUT_OAREC + off + 5] = (v >> 40) & 255;
  rout[OUT_OAREC + off + 6] = (v >> 48) & 255;
  rout[OUT_OAREC + off + 7] = (v >> 56) & 255;
  return 0;
}

func get_i64_outrec(off) {
  return rout[OUT_OAREC + off]
    | (rout[OUT_OAREC + off + 1] << 8)
    | (rout[OUT_OAREC + off + 2] << 16)
    | (rout[OUT_OAREC + off + 3] << 24)
    | (rout[OUT_OAREC + off + 4] << 32)
    | (rout[OUT_OAREC + off + 5] << 40)
    | (rout[OUT_OAREC + off + 6] << 48)
    | (rout[OUT_OAREC + off + 7] << 56);
}

func zero_outrec() {
  let i = 0;
  while (i < OAST_SIZE) { rout[OUT_OAREC + i] = 0; i += 1; }
  return 0;
}

// Builds per-process OAuth state file path in rin[IN_OAPATH..] (and .tmp in rin[IN_OATMP..]).
// Prefers XDG_RUNTIME_DIR (0700 in-RAM tmpfs on Linux desktop), falls back to TMPDIR or /tmp.
func build_oauth_state_paths() {
  let dlen = getenv_to_in(E_XDG_RT.off, E_XDG_RT.len, IN_OAPATH, 3000);
  if (dlen <= 0) {
    dlen = getenv_to_in(E_TMPDIR.off, E_TMPDIR.len, IN_OAPATH, 3000);
  }
  if (dlen <= 0) {
    in_ap_cd(IN_OAPATH, P_TMP_DEF.off, P_TMP_DEF.len);
    dlen = P_TMP_DEF.len;
  }
  while (dlen > 1 && rin[IN_OAPATH + dlen - 1] == 47) { dlen -= 1; }
  let p = IN_OAPATH + dlen;
  p = in_ap_cd(p, P_OAST_PFX.off, P_OAST_PFX.len);
  p = in_ap_u64(p, c_geteuid());
  rin[p] = 45; p += 1;
  p = in_ap_u64(p, c_getpid());
  p = in_ap_cd(p, P_OAST_SUF.off, P_OAST_SUF.len);
  rin[p] = 0;
  let plen = p - IN_OAPATH;

  let i = 0;
  while (i < plen) { rin[IN_OATMP + i] = rin[IN_OAPATH + i]; i += 1; }
  let tp = in_ap_cd(IN_OATMP + plen, P_OAST_TMP.off, P_OAST_TMP.len);
  rin[tp] = 0;
  return plen;
}

// Verifies statx on rin[IN_OAPATH..plen+1] (AT_SYMLINK_NOFOLLOW): S_IFREG, stx_uid == geteuid(), (stx_mode & 077) == 0.
func verify_oauth_state_owner(plen) {
  let rc = c_statx(-100, @rin(IN_OAPATH, plen + 1), 256, 2047, @rout(OUT_STATX, 256));
  if (rc != 0) { return 0; }
  let uid = rout[OUT_STATX + 20]
    | (rout[OUT_STATX + 21] << 8)
    | (rout[OUT_STATX + 22] << 16)
    | (rout[OUT_STATX + 23] << 24);
  if (uid != c_geteuid()) { return 0; }
  let mode = rout[OUT_STATX + 28] | (rout[OUT_STATX + 29] << 8);
  if ((mode & 61440) != 32768) { return 0; }
  if ((mode & 63) != 0) { return 0; }
  return 1;
}

// Hydrates lmeta/lstate OAuth fields from the 0600 per-PID state record (if present & valid).
func oauth_state_load() {
  let plen = build_oauth_state_paths();
  if (verify_oauth_state_owner(plen) != 1) { return 0; }
  // O_RDONLY | O_NOFOLLOW | O_CLOEXEC = 0 | 131072 | 524288 = 655360
  let fd = c_open(@rin(IN_OAPATH, plen + 1), 655360, 0);
  if (fd < 0) { return 0; }
  zero_outrec();
  let got = 0;
  while (got < OAST_SIZE) {
    let n = c_read(fd, @rout(OUT_OAREC + got, OAST_SIZE - got), OAST_SIZE - got);
    if (n <= 0) { break; }
    got += n;
  }
  c_close(fd);
  if (got != OAST_SIZE) { zero_outrec(); return 0; }

  let magic = get_i64_outrec(0);
  let pid = get_i64_outrec(8);
  let expected_magic = (OAST_MAGIC_HI << 32) | OAST_MAGIC_LO;
  if (magic != expected_magic || pid != c_getpid()) {
    zero_outrec();
    return 0;
  }
  let sid = get_i64_outrec(16);
  let active = get_i64_outrec(24);
  let lfd = get_i64_outrec(32);
  let port = get_i64_outrec(40);
  let dl = get_i64_outrec(48);
  let vlen = get_i64_outrec(56);
  let lres = get_i64_outrec(64);

  lmeta[OA_SESSION_ID] = sid;
  lmeta[OA_LAST_RESULT] = lres;
  if (active == 1 && lfd > 2 && lfd <= 65535 && vlen == 43) {
    lmeta[OA_ACTIVE] = 1;
    lmeta[OA_LISTEN_FD] = lfd;
    lmeta[OA_PORT] = port;
    lmeta[OA_DEADLINE_MS] = dl;
    lmeta[OA_VERIFIER_LEN] = vlen;
    let i = 0;
    while (i < vlen) { lstate[ST_VERIFIER + i] = rout[OUT_OAREC + 72 + i]; i += 1; }
  } else {
    lmeta[OA_ACTIVE] = 0;
    lmeta[OA_LISTEN_FD] = -1;
    lmeta[OA_PORT] = 0;
    lmeta[OA_DEADLINE_MS] = 0;
    lmeta[OA_VERIFIER_LEN] = 0;
  }
  zero_outrec();
  return 1;
}

// Saves current lmeta/lstate OAuth fields atomically (0600, O_NOFOLLOW|O_CREAT|O_EXCL -> rename).
// When OA_ACTIVE == 0, verifier bytes are stored as ALL ZEROS while preserving monotonic OA_SESSION_ID.
func oauth_state_save() {
  let plen = build_oauth_state_paths();
  let tlen = plen + P_OAST_TMP.len;
  zero_outrec();
  put_i64_outrec(0, (OAST_MAGIC_HI << 32) | OAST_MAGIC_LO);
  put_i64_outrec(8, c_getpid());
  put_i64_outrec(16, lmeta[OA_SESSION_ID]);
  let act = lmeta[OA_ACTIVE] == 1 ? 1 : 0;
  put_i64_outrec(24, act);
  if (act == 1) {
    put_i64_outrec(32, lmeta[OA_LISTEN_FD]);
    put_i64_outrec(40, lmeta[OA_PORT]);
    put_i64_outrec(48, lmeta[OA_DEADLINE_MS]);
    let vl = lmeta[OA_VERIFIER_LEN];
    if (vl > 43) { vl = 43; }
    if (vl < 0) { vl = 0; }
    put_i64_outrec(56, vl);
    let i = 0;
    while (i < vl) { rout[OUT_OAREC + 72 + i] = lstate[ST_VERIFIER + i]; i += 1; }
  } else {
    put_i64_outrec(32, -1);
    put_i64_outrec(40, 0);
    put_i64_outrec(48, 0);
    put_i64_outrec(56, 0);
  }
  put_i64_outrec(64, lmeta[OA_LAST_RESULT]);

  c_unlink(@rin(IN_OATMP, tlen + 1));
  // O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC = 1 | 64 | 128 | 131072 | 524288 = 655553
  let fd = c_open(@rin(IN_OATMP, tlen + 1), 655553, 384);
  if (fd < 0) { zero_outrec(); return -1; }
  c_fchmod(fd, 384);
  let sent = 0;
  while (sent < OAST_SIZE) {
    let n = c_write(fd, @rout(OUT_OAREC + sent, OAST_SIZE - sent), OAST_SIZE - sent);
    if (n <= 0) { break; }
    sent += n;
  }
  c_close(fd);
  zero_outrec();
  if (sent != OAST_SIZE) {
    c_unlink(@rin(IN_OATMP, tlen + 1));
    return -1;
  }
  // If destination exists, ensure we only replace a regular file owned by us
  if (c_statx(-100, @rin(IN_OAPATH, plen + 1), 256, 2047, @rout(OUT_STATX, 256)) == 0) {
    if (verify_oauth_state_owner(plen) != 1) {
      c_unlink(@rin(IN_OATMP, tlen + 1));
      return -1;
    }
  }
  c_rename(@rin(IN_OATMP, tlen + 1), @rin(IN_OAPATH, plen + 1));
  return 0;
}

// Overwrites state file with zeros and unlinks both state file and .tmp (called on license.shutdown).
func oauth_state_wipe_unlink() {
  let plen = build_oauth_state_paths();
  let tlen = plen + P_OAST_TMP.len;
  if (verify_oauth_state_owner(plen) == 1) {
    // O_WRONLY | O_NOFOLLOW | O_CLOEXEC = 1 | 131072 | 524288 = 655361
    let fd = c_open(@rin(IN_OAPATH, plen + 1), 655361, 0);
    if (fd >= 0) {
      zero_outrec();
      c_write(fd, @rout(OUT_OAREC, OAST_SIZE), OAST_SIZE);
      c_close(fd);
    }
    c_unlink(@rin(IN_OAPATH, plen + 1));
  }
  c_unlink(@rin(IN_OATMP, tlen + 1));
  return 0;
}

func write_err_cd(code, koff, klen) {
  let idl = rmeta[RM_ID_LEN];
  let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, idl);
  p = out_ap_cd(p, R_ERR_1.off, R_ERR_1.len);
  p = out_ap_i64(p, code);
  p = out_ap_cd(p, R_ERR_2.off, R_ERR_2.len);
  p = out_ap_cd(p, koff, klen);
  p = out_ap_cd(p, R_ERR_3.off, R_ERR_3.len);
  rmeta[RM_OUT_LEN] = p;
  rmeta[RM_RESP_FLAGS] = 0;
  return p;
}

func drain_events_into_out() {
  let pos = 0;
  let ev_cnt = 0;
  while (1) {
    let n = lic::pop_event(0);
    if (n <= 0) { break; }
    if (pos + n <= 900000) {
      let i = 0;
      while (i < n) { rout[pos + i] = lio[i]; i += 1; }
      pos += n;
      ev_cnt += 1;
    }
  }
  rmeta[RM_RESP_FLAGS] = ev_cnt > 0 ? 4 : 0;
  return pos;
}

func finish_ok_cd(pos, koff, klen) {
  let idl = rmeta[RM_ID_LEN];
  let p = out_ap_cd(pos, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, idl);
  p = out_ap_cd(p, R_OK_PFX.off, R_OK_PFX.len);
  p = out_ap_cd(p, koff, klen);
  rout[p] = 125; rout[p + 1] = 10; p += 2;
  rmeta[RM_OUT_LEN] = p;
  return p;
}

func finish_ok_lic_io(pos, rc) {
  let idl = rmeta[RM_ID_LEN];
  let p = out_ap_cd(pos, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, idl);
  p = out_ap_cd(p, R_OK_PFX.off, R_OK_PFX.len);
  let i = 0;
  while (i < rc) { rout[p + i] = lio[IO_RESP + i]; i += 1; }
  p += rc;
  rout[p] = 125; rout[p + 1] = 10; p += 2;
  rmeta[RM_OUT_LEN] = p;
  return p;
}

func finish_err_lic(pos, code, mlen) {
  let idl = rmeta[RM_ID_LEN];
  let p = out_ap_cd(pos, R_ID_PFX.off, R_ID_PFX.len);
  p = out_ap_in(p, IN_ID, idl);
  p = out_ap_cd(p, R_ERR_1.off, R_ERR_1.len);
  p = out_ap_i64(p, code);
  p = out_ap_cd(p, R_ERR_2.off, R_ERR_2.len);
  let i = 0;
  while (i < mlen) { rout[p + i] = lio[IO_RESP + i]; i += 1; }
  p += mlen;
  p = out_ap_cd(p, R_ERR_3.off, R_ERR_3.len);
  rmeta[RM_OUT_LEN] = p;
  return p;
}

func has_dotdot_in(off, ln) {
  let i = 0;
  while (i + 1 < ln) {
    if (rin[off + i] == 46 && rin[off + i + 1] == 46) {
      let bef = (i == 0 || rin[off + i - 1] == 47 || rin[off + i - 1] == 92);
      let aft = (i + 2 >= ln || rin[off + i + 2] == 47 || rin[off + i + 2] == 92);
      if (bef && aft) { return 1; }
    }
    i += 1;
  }
  return 0;
}

// Strict RLFX base_dir validation (0 chdir):
// 1..=3800, no control chars (<0x20 or 0x7f), no UNC, absolute ('/' or X:/ or X:\), no '..' segment,
// strip trailing slash, statx(AT_SYMLINK_NOFOLLOW) exists && S_IFDIR (rejects symlinks).
func validate_base_dir(bd_len) {
  if (bd_len <= 0 || bd_len > 3800) { return -1; }
  let i = 0;
  while (i < bd_len) {
    let c = rin[IN_BDIR + i];
    if (c < 32 || c == 127) { return -1; }
    i += 1;
  }
  if (bd_len >= 2 && rin[IN_BDIR] == 92 && rin[IN_BDIR + 1] == 92) { return -1; }
  if (bd_len >= 2 && rin[IN_BDIR] == 47 && rin[IN_BDIR + 1] == 47) { return -1; }
  if (has_dotdot_in(IN_BDIR, bd_len) == 1) { return -1; }

  let min_base = 0;
  if (rin[IN_BDIR] == 47) {
    min_base = 1;
  } else if (bd_len >= 3) {
    let c0 = rin[IN_BDIR];
    let is_drv = (c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122);
    if (is_drv && rin[IN_BDIR + 1] == 58 && (rin[IN_BDIR + 2] == 47 || rin[IN_BDIR + 2] == 92)) {
      min_base = 3;
    }
  }
  if (min_base == 0) { return -1; }

  let ln = bd_len;
  while (ln > min_base && (rin[IN_BDIR + ln - 1] == 47 || rin[IN_BDIR + ln - 1] == 92)) {
    ln -= 1;
  }
  rin[IN_BDIR + ln] = 0;

  let rc = c_statx(-100, @rin(IN_BDIR, ln + 1), 256, 2047, @rout(OUT_STATX, 256));
  if (rc != 0) { return -1; }
  let mode = rout[OUT_STATX + 28] | (rout[OUT_STATX + 29] << 8);
  if ((mode & 61440) != 16384) { return -1; } // S_IFDIR only (rejects symlinks & non-dirs)
  return ln;
}

func validate_sdir_in(off, ln) {
  if (ln <= 0 || ln > 3800) { return 0; }
  let i = 0;
  while (i < ln) {
    let c = rin[off + i];
    if (c < 32 || c == 127) { return 0; }
    i += 1;
  }
  if (has_dotdot_in(off, ln) == 1) { return 0; }
  return 1;
}

// Configures sv backend & secrets_dir from env (RSALE_* prioritized, RUSTSALE_* fallback) + optional args overrides.
// Returns 0 on ok, -1 on invalid secret_store, -2 on invalid secrets_dir.
func configure_vault(has_bd, bd_len, args_idx) {
  let store = -1;
  let sdir_len = 0;

  // 1. Env defaults
  let sn = getenv_to_in(E_SS_RS.off, E_SS_RS.len, IN_SSTORE, 128);
  if (sn <= 0) { sn = getenv_to_in(E_SS_LG.off, E_SS_LG.len, IN_SSTORE, 128); }
  if (sn > 0) {
    store = parse_backend_in(IN_SSTORE, sn);
    if (store < 0) { return -1; }
  } else {
    store = 0; // default keyring
  }

  let dn = getenv_to_in(E_SD_RS.off, E_SD_RS.len, IN_SDIR, 3800);
  if (dn <= 0) { dn = getenv_to_in(E_SD_LG.off, E_SD_LG.len, IN_SDIR, 3800); }
  if (dn > 0) {
    sdir_len = dn;
  }

  // 2. Optional JSON args overrides (for tests & explicit callers)
  if (args_idx >= 0) {
    let ssi = find_key(args_idx, K_SECRET_STORE.off, K_SECRET_STORE.len);
    if (ssi >= 0 && json::node_kind(ssi) != J_NULL) {
      if (json::node_kind(ssi) != J_STRING) { return -1; }
      let ssl = json::unescape_str(ssi, 1024);
      if (ssl <= 0 || ssl > 64) { return -1; }
      let k = 0;
      while (k < ssl) { rin[IN_SSTORE + k] = j_out[1024 + k]; k += 1; }
      store = parse_backend_in(IN_SSTORE, ssl);
      if (store < 0) { return -1; }
    }
    let sdi = find_key(args_idx, K_SECRETS_DIR.off, K_SECRETS_DIR.len);
    if (sdi >= 0 && json::node_kind(sdi) != J_NULL) {
      if (json::node_kind(sdi) != J_STRING) { return -2; }
      let sdl = json::unescape_str(sdi, 1024);
      if (sdl <= 0 || sdl > 3800) { return -2; }
      let k = 0;
      while (k < sdl) { rin[IN_SDIR + k] = j_out[1024 + k]; k += 1; }
      if (validate_sdir_in(IN_SDIR, sdl) != 1) { return -2; }
      sdir_len = sdl;
    }
  }

  // 3. Default secrets_dir = <base_dir>/secrets when base_dir is provided
  if (sdir_len <= 0 && has_bd == 1 && bd_len > 0) {
    let sep = 47;
    let si = 0;
    while (si < bd_len) {
      if (rin[IN_BDIR + si] == 92) { sep = 92; break; }
      si += 1;
    }
    let k = 0;
    while (k < bd_len) { rin[IN_SDIR + k] = rin[IN_BDIR + k]; k += 1; }
    let pos = bd_len;
    if (pos > 0 && rin[IN_SDIR + pos - 1] != 47 && rin[IN_SDIR + pos - 1] != 92) {
      rin[IN_SDIR + pos] = sep;
      pos += 1;
    }
    k = 0;
    while (k < S_SECRETS_NAME.len) { rin[IN_SDIR + pos + k] = cd[S_SECRETS_NAME.off + k]; k += 1; }
    sdir_len = pos + S_SECRETS_NAME.len;
  }

  rmeta[RM_STORE] = store;
  rmeta[RM_SDIR_LEN] = sdir_len;
  return 0;
}

export func init_bufs() {
  if (region_len(rin) < 557056) { region_new(rin, 557056); }
  if (region_len(rout) < 1048576) { region_new(rout, 1048576); }
  if (region_len(rmeta) < 64) { region_new(rmeta, 64); }
  rmeta[RM_OUT_LEN] = 0;
  rmeta[RM_RESP_FLAGS] = 0;
  rmeta[RM_OPENED_OA] = 0;
  return 0;
}

export func abort_on_small_buf() {
  if (rmeta[RM_OPENED_OA] == 1) {
    if (region_len(lmeta) >= 256 && region_len(lstate) >= 655360) {
      oauth_state_load();
      let lfd = lmeta[OA_LISTEN_FD];
      if (lfd > 2) { c_close(lfd); }
      lmeta[OA_LISTEN_FD] = -1;
      lmeta[OA_ACTIVE] = 0;
      lmeta[OA_VERIFIER_LEN] = 0;
      oauth_state_save();
    }
    rmeta[RM_OPENED_OA] = 0;
  }
  return 0;
}

export func handle_request(has_bd, bd_len, json_len) {
  rmeta[RM_OUT_LEN] = 0;
  rmeta[RM_RESP_FLAGS] = 0;
  rmeta[RM_OPENED_OA] = 0;

  // Default id = "null"
  let i = 0;
  while (i < K_NULL.len) { rin[IN_ID + i] = cd[K_NULL.off + i]; i += 1; }
  rmeta[RM_ID_LEN] = K_NULL.len;

  json::init();
  if (region_len(j_src) < 524288) { region_new(j_src, 524288); }
  if (region_len(j_out) < 131072) { region_new(j_out, 131072); }

  i = 0;
  while (i < json_len) { j_src[i] = rin[i]; i += 1; }
  let nc = json::parse(json_len);
  if (nc <= 0 || json::node_kind(0) != J_OBJECT) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }

  // Optional id
  let id_idx = find_key(0, K_ID.off, K_ID.len);
  if (id_idx >= 0) {
    let ik = json::node_kind(id_idx);
    if (ik == J_STRING) {
      let soff = json::node_off(id_idx) - 1;
      let slen = json::node_len(id_idx) + 2;
      if (soff < 0 || slen > 128) {
        jsrc_zero(json_len);
        write_err_cd(-107, ERR_BAD_ID.off, ERR_BAD_ID.len);
        return 0;
      }
      i = 0;
      while (i < slen) { rin[IN_ID + i] = j_src[soff + i]; i += 1; }
      rmeta[RM_ID_LEN] = slen;
    } else if (ik == J_NUMBER || ik == J_NULL) {
      let soff = json::node_off(id_idx);
      let slen = json::node_len(id_idx);
      if (slen > 128) {
        jsrc_zero(json_len);
        write_err_cd(-107, ERR_BAD_ID.off, ERR_BAD_ID.len);
        return 0;
      }
      i = 0;
      while (i < slen) { rin[IN_ID + i] = j_src[soff + i]; i += 1; }
      rmeta[RM_ID_LEN] = slen;
    } else {
      jsrc_zero(json_len);
      write_err_cd(-107, ERR_BAD_ID.off, ERR_BAD_ID.len);
      return 0;
    }
  }

  // Required op
  let op_idx = find_key(0, K_OP.off, K_OP.len);
  if (op_idx < 0 || json::node_kind(op_idx) != J_STRING) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }
  let op_len = json::unescape_str(op_idx, 1024);
  if (op_len <= 0 || op_len > 128) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
    return 0;
  }
  i = 0;
  while (i < op_len) { rin[IN_OP + i] = j_out[1024 + i]; i += 1; }
  rmeta[RM_OP_LEN] = op_len;

  // Optional args (object or null)
  let args_idx = -1;
  let aoff = 0;
  let alen = 0;
  let ai = find_key(0, K_ARGS.off, K_ARGS.len);
  if (ai >= 0 && json::node_kind(ai) != J_NULL) {
    if (json::node_kind(ai) != J_OBJECT) {
      jsrc_zero(json_len);
      write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
      return 0;
    }
    args_idx = ai;
    aoff = json::node_off(ai);
    alen = json::node_len(ai);
  }

  let idl = rmeta[RM_ID_LEN];

  // Fast-path system ops (no vault/TLS init needed)
  if (eq_in_cd(IN_OP, op_len, OP_PING.off, OP_PING.len) == 1) {
    jsrc_zero(json_len);
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, idl);
    p = out_ap_cd(p, R_PONG.off, R_PONG.len);
    rmeta[RM_OUT_LEN] = p;
    rmeta[RM_RESP_FLAGS] = 0;
    return 0;
  }
  if (eq_in_cd(IN_OP, op_len, OP_WINFO.off, OP_WINFO.len) == 1 ||
      eq_in_cd(IN_OP, op_len, OP_EINFO.off, OP_EINFO.len) == 1 ||
      eq_in_cd(IN_OP, op_len, OP_LINFO.off, OP_LINFO.len) == 1) {
    jsrc_zero(json_len);
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, idl);
    p = out_ap_cd(p, R_INFO.off, R_INFO.len);
    rmeta[RM_OUT_LEN] = p;
    rmeta[RM_RESP_FLAGS] = 0;
    return 0;
  }

  // Classify license op
  // 1=status, 2=refresh, 3=signOut, 4=oauthBegin/signInWithGoogle, 5=cancelGoogleSignIn, 6=prepareUserWorkspace, 7=oauthAwait, 8=shutdown
  let opc = 0;
  if (eq_in_cd(IN_OP, op_len, OP_STATUS.off, OP_STATUS.len) == 1) { opc = 1; }
  else if (eq_in_cd(IN_OP, op_len, OP_REFRESH.off, OP_REFRESH.len) == 1) { opc = 2; }
  else if (eq_in_cd(IN_OP, op_len, OP_SIGNOUT.off, OP_SIGNOUT.len) == 1) { opc = 3; }
  else if (eq_in_cd(IN_OP, op_len, OP_OAUTH_BEGIN.off, OP_OAUTH_BEGIN.len) == 1 ||
           eq_in_cd(IN_OP, op_len, OP_GOOGLE_IN.off, OP_GOOGLE_IN.len) == 1) { opc = 4; }
  else if (eq_in_cd(IN_OP, op_len, OP_GOOGLE_CANC.off, OP_GOOGLE_CANC.len) == 1) { opc = 5; }
  else if (eq_in_cd(IN_OP, op_len, OP_PREP_WS.off, OP_PREP_WS.len) == 1) { opc = 6; }
  else if (eq_in_cd(IN_OP, op_len, OP_OAUTH_AWAIT.off, OP_OAUTH_AWAIT.len) == 1) { opc = 7; }
  else if (eq_in_cd(IN_OP, op_len, OP_SHUTDOWN.off, OP_SHUTDOWN.len) == 1) { opc = 8; }

  if (opc == 0) {
    jsrc_zero(json_len);
    write_err_cd(-104, ERR_UNSUP.off, ERR_UNSUP.len);
    return 0;
  }

  // Handle license.shutdown cleanly (even without base_dir)
  if (opc == 8) {
    jsrc_zero(json_len);
    sv::init();
    lic::init();
    oauth_state_load();
    lic::shutdown();
    oauth_state_wipe_unlink();
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, idl);
    p = out_ap_cd(p, R_SHUTDOWN.off, R_SHUTDOWN.len);
    rmeta[RM_OUT_LEN] = p;
    rmeta[RM_RESP_FLAGS] = 0;
    return 0;
  }

  // Validate base_dir if HAS_BASE_DIR == 1 (or required for prepareUserWorkspace)
  let trim_bd = 0;
  if (has_bd == 1) {
    trim_bd = validate_base_dir(bd_len);
    if (trim_bd <= 0) {
      jsrc_zero(json_len);
      write_err_cd(-100, ERR_BDIR.off, ERR_BDIR.len);
      return 0;
    }
  } else if (opc == 6) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_BDIR.off, ERR_BDIR.len);
    return 0;
  }
  rmeta[RM_BD_LEN] = trim_bd;

  // Parse oauthAwait args BEFORE zeroing json.src!
  let await_ms = 100;
  let has_req_sid = 0;
  let req_sid = 0;
  if (opc == 7 && args_idx >= 0) {
    let wi = find_key(args_idx, K_WAIT_MS.off, K_WAIT_MS.len);
    if (wi >= 0 && json::node_kind(wi) != J_NULL) {
      if (json::node_kind(wi) != J_NUMBER) {
        jsrc_zero(json_len);
        write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
        return 0;
      }
      let wv = json::read_i64(wi);
      if (json::last_status() != 0 || wv < 0) {
        jsrc_zero(json_len);
        write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
        return 0;
      }
      if (wv > 5000) { wv = 5000; }
      await_ms = wv;
    }
    let si = find_key(args_idx, K_SESSION_ID.off, K_SESSION_ID.len);
    if (si >= 0 && json::node_kind(si) != J_NULL) {
      if (json::node_kind(si) != J_NUMBER) {
        jsrc_zero(json_len);
        write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
        return 0;
      }
      let svv = json::read_i64(si);
      if (json::last_status() != 0 || svv <= 0) {
        jsrc_zero(json_len);
        write_err_cd(-100, ERR_INVAL.off, ERR_INVAL.len);
        return 0;
      }
      has_req_sid = 1;
      req_sid = svv;
    }
  }

  // Configure secret_store & secrets_dir from env + optional args overrides
  let vrc = configure_vault(has_bd, trim_bd, args_idx);
  if (vrc == -1) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_SSTORE.off, ERR_SSTORE.len);
    return 0;
  }
  if (vrc == -2) {
    jsrc_zero(json_len);
    write_err_cd(-100, ERR_SDIR.off, ERR_SDIR.len);
    return 0;
  }

  // Initialize sv + lic
  sv::init();
  let sdir_len = rmeta[RM_SDIR_LEN];
  if (sdir_len > 0) {
    i = 0;
    while (i < sdir_len) { sv_cfg[i] = rin[IN_SDIR + i]; i += 1; }
  }
  sv::configure(rmeta[RM_STORE], sdir_len, 0);
  lic::init();

  if (has_bd == 1 && trim_bd > 0) {
    i = 0;
    while (i < trim_bd) { lio[i] = rin[IN_BDIR + i]; i += 1; }
    lic::set_data_dir(trim_bd);
    i = 0;
    while (i < trim_bd) { lio[i] = 0; i += 1; }
  }

  // Copy raw args JSON into lio[0..alen] before wiping j_src
  if (alen > 0) {
    i = 0;
    while (i < alen) { lio[i] = j_src[aoff + i]; i += 1; }
  }
  jsrc_zero(json_len);

  // Dispatch license.oauthAwait (opc == 7)
  if (opc == 7) {
    i = 0; while (i < alen) { lio[i] = 0; i += 1; }
    oauth_state_load();
    let cur_sid = lmeta[OA_SESSION_ID];
    if (lmeta[OA_ACTIVE] == 0 || (has_req_sid == 1 && req_sid != cur_sid)) {
      finish_ok_cd(0, R_AW_IDLE.off, R_AW_IDLE.len);
      rmeta[RM_RESP_FLAGS] = 0;
      lic::cleanup_call();
      return 0;
    }

    // Check timeout before polling
    let now0 = mono_ms();
    lic::poll_tick(now0);
    if (lmeta[OA_ACTIVE] == 0) {
      oauth_state_save();
      let pos = drain_events_into_out();
      finish_ok_cd(pos, R_AW_TIMEOUT.off, R_AW_TIMEOUT.len);
      lic::cleanup_call();
      return 0;
    }

    let rem = lmeta[OA_DEADLINE_MS] - now0;
    let eff = await_ms;
    if (rem < eff) { eff = rem; }
    if (eff < 0) { eff = 0; }

    let pr = lic_oauth::poll_listen(eff);
    if (pr > 0) {
      lic::oauth_on_readable();
      if (lmeta[OA_ACTIVE] == 0) {
        oauth_state_save();
        let pos = drain_events_into_out();
        if (lmeta[OA_LAST_RESULT] == 1) {
          finish_ok_cd(pos, R_AW_COMP.off, R_AW_COMP.len);
        } else {
          finish_ok_cd(pos, R_AW_ERR.off, R_AW_ERR.len);
        }
        lic::cleanup_call();
        return 0;
      }
    }

    // Re-check timeout after poll (or after non-/callback 404 like /favicon.ico)
    lic::poll_tick(mono_ms());
    if (lmeta[OA_ACTIVE] == 0) {
      oauth_state_save();
      let pos = drain_events_into_out();
      finish_ok_cd(pos, R_AW_TIMEOUT.off, R_AW_TIMEOUT.len);
      lic::cleanup_call();
      return 0;
    }

    // Still pending
    let p = out_ap_cd(0, R_ID_PFX.off, R_ID_PFX.len);
    p = out_ap_in(p, IN_ID, idl);
    p = out_ap_cd(p, R_OK_PFX.off, R_OK_PFX.len);
    p = out_ap_cd(p, R_AW_PEND_1.off, R_AW_PEND_1.len);
    p = out_ap_i64(p, cur_sid);
    rout[p] = 125; rout[p + 1] = 125; rout[p + 2] = 10; p += 3;
    rmeta[RM_OUT_LEN] = p;
    rmeta[RM_RESP_FLAGS] = 0;
    lic::cleanup_call();
    return 0;
  }

  // Hydrate OAuth state for ops that touch OAuth (signOut=3, oauthBegin=4, cancel=5)
  let oa_loaded = 0;
  if (opc == 3 || opc == 4 || opc == 5) {
    oa_loaded = oauth_state_load();
  }

  let rc = lic::dispatch_op(opc, alen);
  i = 0; while (i < alen) { lio[i] = 0; i += 1; }

  if (opc == 4 || ((opc == 3 || opc == 5) && oa_loaded == 1)) {
    oauth_state_save();
    if (opc == 4 && rc >= 0) {
      rmeta[RM_OPENED_OA] = 1;
    }
  }

  let pos = drain_events_into_out();
  if (rc < 0) {
    finish_err_lic(pos, lmeta[M_ERR_CODE], lmeta[M_OUT_LEN]);
  } else {
    finish_ok_lic_io(pos, rc);
  }

  lic::cleanup_call();
  return 0;
}
