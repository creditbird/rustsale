module wa_astate_h;
cap STDIO|NET|FS_READ|CLOCK|FFI|DIVERGE;
// RS #479 phase 1: unit harness of wa_astate.wl (known-answer tests, bun rul-core/wa/tests/wa_astate_rs479.test.ts). NOT part of the worker.
//   argv[1] = command, stdin = TLV args [u32 BE len][bytes]..., stdout = [i64 LE status][payload]. Same convention as wa-rl m1_harness.
region mem "wam.mem" 0 u8 167772160 import;
region io "wam.io" 1 u8 67108864 import;
region aux "wam.aux" 2 u8 4096 import;
import wa_crypto::init(0);
import wa_crypto::sha256(4);
import wa_crypto::sha512(4);
import wa_crypto::hmac_sha256(4);
import wa_crypto::hkdf(4);
import wa_proto::pb_init(4);
import wa_proto::pb_next(4);

include "prelude.wl";
include "wa_layout.wl";
include "wa_astate.wl";

const ARGT = 0x4100;
const STAT = 0x4F00;
const IN_BASE = 0x10000;

func ao(i) { return ld32be(ARGT + i * 8); }
func al(i) { return ld32be(ARGT + i * 8 + 4); }
func u32arg(i) { return ld32be(ao(i)); }
func u64arg(i) { return ld64be(ao(i)); }

func parse_args(base, n) {
  let p = 0; let k = 0;
  while (p < n) {
    if (p + 4 > n) { return WA_ERR_PROTO; }
    let l = ld32be(base + p);
    p += 4;
    if (p + l > n) { return WA_ERR_PROTO; }
    if (k >= 12) { return WA_ERR_PROTO; }
    st32be(ARGT + k * 8, base + p);
    st32be(ARGT + k * 8 + 4, l);
    p += l; k += 1;
  }
  return k;
}

func read_all() {
  let tot = 0;
  while (1) {
    if (tot + IN_BASE + 65536 > region_len(mem)) { ensure_mem(tot + IN_BASE + 131072); }
    let n = sys_read(0, mem, IN_BASE + tot, 65536);
    if (n <= 0) { break; }
    tot += n;
    if (tot > 8388608) { break; }
  }
  return tot;
}

func emit(status, ooff, olen) {
  st64le(STAT, status);
  sys_write(1, mem, STAT, 8);
  if (olen > 0) { sys_write(1, mem, ooff, olen); }
  return 0;
}

func parse_cmd() {
  if (sys_argc() < 1) { return 0 - 1; }
  let n = sys_argv(0, mem, 0x4000, 32);
  let i = 0; let v = 0;
  while (i < n) { v = v * 10 + (mem[0x4000 + i] - 48); i += 1; }
  return v;
}

// 1 hmac512(key, msg) -> 64 B
// 2 expand(keyData) -> 160 B
// 3 value_mac(op u32, keyId, data, keyData) -> 32 B (key expanded from keyData)
// 4 index_mac(keyData, index) -> 32 B
// 5 snapshot_mac(keyData, ltHash128, version u64, name) -> 32 B
// 6 patch_mac(keyData, snapshotMac32 || tails, version u64, name) -> 32 B
// 7 lthash(state128, removed(n*32), added(n*32)) -> 128 B
// 8 mac_tail_len(u32) -> status = length
// 9 key share parse(AppStateSyncKeyShare) -> status = keys, payload = per key [u32 id len][id][u32 data len][data]
// 10 lthash_op(state128, item, sub u32) -> 128 B   (a single item of any length)
// 11 patch_mac_direct(patchKey32, snapshotMac32 || tails, version u64, name) -> 32 B   (key used as is, for the whatsapp-rust vectors)
func run(cmd, out) {
  let r = 0;
  // scratch for the MAC builders: 1 MiB after the output area
  as_use(0, sp_mk(out + 0x1000, 0x100000));
  let res = out + 0x1000;
  if (cmd == 1) {
    cpy(out + 0x2000 + 128, ao(1), al(1));
    r = as_hmac512p(sp_mk(ao(0), al(0)), al(1), out, out + 0x2000);
    zero(out + 0x2000, 128 + al(1));
    return emit(r, out, r < 0 ? 0 : 64);
  }
  if (cmd == 2) { r = as_expand_keys(sp_mk(ao(0), al(0)), out); return emit(r, out, r < 0 ? 0 : 160); }
  if (cmd == 3) {
    r = as_expand_keys(sp_mk(ao(3), al(3)), AS_KEYS);
    if (r < 0) { return emit(r, out, 0); }
    r = as_value_mac(u32arg(0), sp_mk(ao(1), al(1)), sp_mk(ao(2), al(2)), 0);
    return emit(r, res, r < 0 ? 0 : 32);
  }
  if (cmd == 4) {
    r = as_expand_keys(sp_mk(ao(0), al(0)), AS_KEYS);
    if (r < 0) { return emit(r, out, 0); }
    r = as_index_mac(sp_mk(ao(1), al(1)));
    return emit(r, res, r < 0 ? 0 : 32);
  }
  if (cmd == 5) {
    r = as_expand_keys(sp_mk(ao(0), al(0)), AS_KEYS);
    if (r < 0) { return emit(r, out, 0); }
    r = as_snapshot_mac(ao(1), u64arg(2), sp_mk(ao(3), al(3)), 0);
    return emit(r, res, r < 0 ? 0 : 32);
  }
  if (cmd == 6) {
    r = as_expand_keys(sp_mk(ao(0), al(0)), AS_KEYS);
    if (r < 0) { return emit(r, out, 0); }
    r = as_patch_mac(sp_mk(ao(1), al(1)), u64arg(2), sp_mk(ao(3), al(3)), 0);
    return emit(r, res, r < 0 ? 0 : 32);
  }
  if (cmd == 7) {
    if (al(0) != 128) { return emit(WA_ERR_ARG, out, 0); }
    cpy(out, ao(0), 128);
    r = as_lth_apply(out, sp_mk(ao(1), al(1)), sp_mk(ao(2), al(2)), 0);
    return emit(r, out, r < 0 ? 0 : 128);
  }
  if (cmd == 8) { return emit(as_mac_tail_len(u32arg(0)), out, 0); }
  if (cmd == 9) {
    r = as_ks_parse(sp_mk(ao(0), al(0)));
    if (r < 0) { return emit(r, out, 0); }
    let p = out; let i = 0;
    while (i < r) {
      let e = AS_KTAB + i * AS_KESZ;
      st32be(p, ld64le(e)); cpy(p + 4, e + 16, ld64le(e)); p += 4 + ld64le(e);
      st32be(p, ld64le(e + 8)); cpy(p + 4, e + 64, ld64le(e + 8)); p += 4 + ld64le(e + 8);
      i += 1;
    }
    return emit(r, out, p - out);
  }
  if (cmd == 10) {
    if (al(0) != 128) { return emit(WA_ERR_ARG, out, 0); }
    cpy(out, ao(0), 128);
    r = as_lth_op(out, ao(1), al(1), u32arg(2));
    return emit(r, out, r < 0 ? 0 : 128);
  }
  if (cmd == 11) {
    if (al(0) != 32) { return emit(WA_ERR_ARG, out, 0); }
    cpy(AS_KEYS + 128, ao(0), 32);
    r = as_patch_mac(sp_mk(ao(1), al(1)), u64arg(2), sp_mk(ao(3), al(3)), 0);
    zero(AS_KEYS, 160);
    return emit(r, res, r < 0 ? 0 : 32);
  }
  return emit(0 - 999, 0, 0);
}

export func main() {
  wa_crypto::init();
  let cmd = parse_cmd();
  let n = read_all();
  let k = parse_args(IN_BASE, n);
  if (k < 0) { emit(k, 0, 0); sys_exit(1); return 1; }
  let out = ((IN_BASE + n + 0x1000) + 15) & (0 - 16);
  if (ensure_mem(out + 0x400000) < 0) { emit(WA_ERR_NOMEM, 0, 0); sys_exit(1); return 1; }
  if (ensure_mem(0x00800000) < 0) { emit(WA_ERR_NOMEM, 0, 0); sys_exit(1); return 1; }
  run(cmd, out);
  sys_exit(0);
  return 0;
}
