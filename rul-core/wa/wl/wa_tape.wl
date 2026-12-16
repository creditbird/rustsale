// RS #385 M4a step 3: WABinary "tape" helpers (textually included into wa_domain_ops).
// tape: str := u32 BE len + bytes; node := 'N' tag:str nattr:u16 ckind:u8 {key:str val}*nattr body
//       val := 0 str (decoder output) | 1 user server device integrator (encoder only)
//       ckind 0 none | 1 string | 2 bytes | 3 nodes; body (1)/(2): u32 len + bytes, (3): u32 count + node*count
// All walkers are iterative (no recursion); tapes come from wb_decode so their structure is already validated.

// ---------- builders (cursor p in wam.mem, returns the new cursor) ----------
func tp_s_cd(p, d, n) { st32be(p, n); let i = 0; while (i < n) { mem[p + 4 + i] = cd[d + i]; i += 1; } return p + 4 + n; }
func tp_s_mem(p, o, n) { st32be(p, n); cpy(p + 4, o, n); return p + 4 + n; }
// node header with a tag literal; attrs/body follow
func tp_node(p, tag_d, tag_n, nattr_ck) {
  mem[p] = 78;
  let q = tp_s_cd(p + 1, tag_d, tag_n);
  st16be(q, nattr_ck >> 8);
  mem[q + 2] = nattr_ck & 255;
  return q + 3;
}
// attribute: key literal (cd), value literal (cd)
func tp_a_cc(p, ksp, vsp) {
  let q = tp_s_cd(p, sp_off(ksp), sp_len(ksp));
  mem[q] = 0;
  return tp_s_cd(q + 1, sp_off(vsp), sp_len(vsp));
}
// attribute: key literal (cd), value bytes in wam.mem
func tp_a_cm(p, ksp, vsp) {
  let q = tp_s_cd(p, sp_off(ksp), sp_len(ksp));
  mem[q] = 0;
  return tp_s_mem(q + 1, sp_off(vsp), sp_len(vsp));
}
func tp_body_b(p, o, n) { return tp_s_mem(p, o, n); }          // ckind 1 or 2 body
func tp_body_cnt(p, c) { st32be(p, c); return p + 4; }         // ckind 3 body header
// whole leaf node <tag> with ckind 2 bytes body (no attrs)
func tp_leaf_b(p, tag_d, tag_n, bsp) {
  let q = tp_node(p, tag_d, tag_n, 2);
  return tp_body_b(q, sp_off(bsp), sp_len(bsp));
}

// ---------- readers (p = pointer to a node start) ----------
func tp_tag(p) { return sp_mk(p + 5, ld32be(p + 1)); }
func tp_ap(p) { return p + 5 + ld32be(p + 1) + 3; }             // first attribute
func tp_nattr(p) { return ld16be(p + 5 + ld32be(p + 1)); }
func tp_ck(p) { return mem[p + 5 + ld32be(p + 1) + 2]; }
// pointer to the body (after all attributes)
func tp_bodyp(p) {
  let n = tp_nattr(p);
  let q = tp_ap(p);
  let i = 0;
  while (i < n) {
    q += 4 + ld32be(q);                // key
    let vk = mem[q]; q += 1;
    if (vk == 0) { q += 4 + ld32be(q); }
    else { q += 4 + ld32be(q); q += 4 + ld32be(q); q += 4; }
    i += 1;
  }
  return q;
}
// end of the whole node (including all descendants)
func tp_skip(p) {
  let need = 1;
  while (need > 0) {
    let b = tp_bodyp(p);
    let ck = tp_ck(p);
    need -= 1;
    if (ck == 1 || ck == 2) { p = b + 4 + ld32be(b); }
    else if (ck == 3) { need += ld32be(b); p = b + 4; }
    else { p = b; }
  }
  return p;
}
// value span of attribute `key` (cd literal), or -1
func tp_attr(p, kd, kn) {
  let n = tp_nattr(p);
  let q = tp_ap(p);
  let i = 0;
  while (i < n) {
    let kl = ld32be(q);
    let hit = eq_mem_cd(q + 4, kl, kd, kn);
    q += 4 + kl;
    let vk = mem[q]; q += 1;
    let vl = ld32be(q);
    if (vk == 0) {
      if (hit) { return sp_mk(q + 4, vl); }
      q += 4 + vl;
    } else {
      q += 4 + vl; q += 4 + ld32be(q); q += 4;
    }
    i += 1;
  }
  return -1;
}
func eq_mem_cd(o, n, d, dn) {
  if (n != dn) { return 0; }
  let i = 0;
  while (i < n) { if (mem[o + i] != cd[d + i]) { return 0; } i += 1; }
  return 1;
}
// content span of a ckind 1/2 node, or -1
func tp_content(p) {
  let ck = tp_ck(p);
  if (ck != 1 && ck != 2) { return -1; }
  let b = tp_bodyp(p);
  return sp_mk(b + 4, ld32be(b));
}
func tp_nchild(p) {
  if (tp_ck(p) != 3) { return 0; }
  return ld32be(tp_bodyp(p));
}
func tp_child0(p) { return tp_bodyp(p) + 4; }
// first direct child with tag (cd literal) or -1
func tp_child(p, kd, kn) {
  let c = tp_nchild(p);
  let q = tp_child0(p);
  let i = 0;
  while (i < c) {
    let t = tp_tag(q);
    if (eq_mem_cd(sp_off(t), sp_len(t), kd, kn)) { return q; }
    q = tp_skip(q);
    i += 1;
  }
  return -1;
}
// i-th direct child (0-based) or -1
func tp_child_at(p, idx) {
  let c = tp_nchild(p);
  if (idx < 0 || idx >= c) { return -1; }
  let q = tp_child0(p);
  let i = 0;
  while (i < idx) { q = tp_skip(q); i += 1; }
  return q;
}
func tp_is_tag(p, kd, kn) { let t = tp_tag(p); return eq_mem_cd(sp_off(t), sp_len(t), kd, kn); }
// big-endian integer of a bytes span (<= 8 bytes)
func be_int(o, n) {
  let v = 0; let i = 0;
  while (i < n && i < 8) { v = (v << 8) | mem[o + i]; i += 1; }
  return v;
}
