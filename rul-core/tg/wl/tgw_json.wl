// rsale-tg-worker: tiny JSON scanner + appenders over tgm.mem (textually included; requires region `mem` and a module-level `data`). No recursion, bounded depth, never traps on short input.
// and a module-level `data` of its own for literals). No recursion, bounded depth, never traps on short input.

func js_ws(p, e) {
  while (p < e) {
    let c = mem[p];
    if (c == 32 || c == 10 || c == 13 || c == 9) { p += 1; } else { break; }
  }
  return p;
}

// p at '"'. Returns position after the closing quote, or -1 (control char / unterminated).
func js_str(p, e) {
  p += 1;
  while (p < e) {
    let c = mem[p];
    if (c == 34) { return p + 1; }
    if (c < 32) { return -1; }
    if (c == 92) { p += 2; } else { p += 1; }
  }
  return -1;
}

// Skips exactly one JSON value starting at p (after optional ws). Returns the position after it or -1.
func js_skip(p, e) {
  p = js_ws(p, e);
  if (p >= e) { return -1; }
  let c = mem[p];
  if (c == 34) { return js_str(p, e); }
  if (c == 123 || c == 91) {
    let depth = 0;
    while (p < e) {
      let d = mem[p];
      if (d == 34) {
        p = js_str(p, e);
        if (p < 0) { return -1; }
      } else {
        if (d == 123 || d == 91) {
          depth += 1;
          if (depth > 32) { return -1; }
        } else {
          if (d == 125 || d == 93) {
            depth -= 1;
            if (depth == 0) { return p + 1; }
          }
        }
        p += 1;
      }
    }
    return -1;
  }
  let s = p;
  while (p < e) {
    let d = mem[p];
    if (d == 44 || d == 125 || d == 93 || d == 32 || d == 10 || d == 13 || d == 9) { break; }
    p += 1;
  }
  if (p == s) { return -1; }
  return p;
}

// Member iterator. p points at '}' or at the '"' starting a member key.
// out (mem, 40 B): +0 key off, +8 key len (raw, no quotes), +16 value off, +24 value len, +32 next p.
// Returns 1 member / 0 end of object (out+32 = position after '}') / -1 malformed.
func js_next(p, e, out) {
  if (p >= e) { return -1; }
  if (mem[p] == 125) { st64le(out + 32, p + 1); return 0; }
  if (mem[p] != 34) { return -1; }
  let ke = js_str(p, e);
  if (ke < 0) { return -1; }
  st64le(out, p + 1);
  st64le(out + 8, ke - p - 2);
  let q = js_ws(ke, e);
  if (q >= e || mem[q] != 58) { return -1; }
  q = js_ws(q + 1, e);
  let ve = js_skip(q, e);
  if (ve < 0) { return -1; }
  st64le(out + 16, q);
  st64le(out + 24, ve - q);
  q = js_ws(ve, e);
  if (q >= e) { return -1; }
  if (mem[q] == 44) {
    q = js_ws(q + 1, e);
    if (q >= e || mem[q] != 34) { return -1; }
    st64le(out + 32, q);
    return 1;
  }
  if (mem[q] == 125) { st64le(out + 32, q); return 1; }
  return -1;
}

// mem[o..o+n) == data literal [d, d+dn)
func eq_cd(o, n, d, dn) {
  if (n != dn) { return 0; }
  let i = 0;
  while (i < n) {
    if (mem[o + i] != cd[d + i]) { return 0; }
    i += 1;
  }
  return 1;
}

// JSON integer literal (digits only, 1..16 digits). Returns the value or -1.
func js_int(o, n) {
  if (n <= 0 || n > 16) { return -1; }
  let i = 0; let v = 0;
  while (i < n) {
    let c = mem[o + i];
    if (c < 48 || c > 57) { return -1; }
    v = v * 10 + (c - 48);
    i += 1;
  }
  return v;
}

// ---- appenders: write at dst, return the new end ----
func ap_cd(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = cd[o + i]; i += 1; } return dst + n; }
func ap_mem(dst, src, n) { let i = 0; while (i < n) { mem[dst + i] = mem[src + i]; i += 1; } return dst + n; }
func ap_i(dst, v) {
  if (v < 0) { mem[dst] = 45; dst += 1; v = 0 - v; }
  if (v == 0) { mem[dst] = 48; return dst + 1; }
  let t = v; let n = 0;
  while (t > 0) { n += 1; t = t / 10; }
  let i = n;
  while (i > 0) {
    i -= 1;
    let q = v / 10;
    mem[dst + i] = 48 + (v - q * 10);
    v = q;
  }
  return dst + n;
}
// Quoted, escaped JSON string of raw bytes mem[src..src+n). Control bytes become a space.
func ap_jstr(dst, src, n) {
  mem[dst] = 34; dst += 1;
  let i = 0;
  while (i < n) {
    let c = mem[src + i];
    if (c == 34 || c == 92) { mem[dst] = 92; mem[dst + 1] = c; dst += 2; }
    else {
      if (c < 32 || c == 127) { mem[dst] = 32; dst += 1; }
      else { mem[dst] = c; dst += 1; }
    }
    i += 1;
  }
  mem[dst] = 34;
  return dst + 1;
}

// ---- JSON string unescape ----
// Raw JSON string content mem[src..src+n) (without the quotes) -> UTF-8 bytes at dst (cap bytes). Handles \" \\ \/ \b \f \n \r \t \uXXXX
// (surrogate pairs included). Returns the byte length, or -1 on a bad escape / lone surrogate / overflow. Never reads past src+n.
func hex4(o) {
  let v = 0; let k = 0;
  while (k < 4) {
    let c = mem[o + k];
    let d = 0 - 1;
    if (c >= 48 && c <= 57) { d = c - 48; }
    else if (c >= 97 && c <= 102) { d = c - 87; }
    else if (c >= 65 && c <= 70) { d = c - 55; }
    if (d < 0) { return -1; }
    v = (v << 4) | d;
    k += 1;
  }
  return v;
}
func put_utf8(dst, cp) {
  if (cp < 128) { mem[dst] = cp; return 1; }
  if (cp < 2048) { mem[dst] = 192 | (cp >> 6); mem[dst + 1] = 128 | (cp & 63); return 2; }
  if (cp < 65536) { mem[dst] = 224 | (cp >> 12); mem[dst + 1] = 128 | ((cp >> 6) & 63); mem[dst + 2] = 128 | (cp & 63); return 3; }
  mem[dst] = 240 | (cp >> 18); mem[dst + 1] = 128 | ((cp >> 12) & 63); mem[dst + 2] = 128 | ((cp >> 6) & 63); mem[dst + 3] = 128 | (cp & 63);
  return 4;
}
func js_unesc(src, n, dst, cap) {
  let i = 0; let w = 0;
  while (i < n) {
    let c = mem[src + i];
    if (w + 4 > cap) { return -1; }
    if (c != 92) { mem[dst + w] = c; w += 1; i += 1; continue; }
    i += 1;
    if (i >= n) { return -1; }
    let e = mem[src + i];
    i += 1;
    if (e == 34 || e == 92 || e == 47) { mem[dst + w] = e; w += 1; }
    else if (e == 98) { mem[dst + w] = 8; w += 1; }
    else if (e == 102) { mem[dst + w] = 12; w += 1; }
    else if (e == 110) { mem[dst + w] = 10; w += 1; }
    else if (e == 114) { mem[dst + w] = 13; w += 1; }
    else if (e == 116) { mem[dst + w] = 9; w += 1; }
    else if (e == 117) {
      if (i + 4 > n) { return -1; }
      let cp = hex4(src + i);
      if (cp < 0) { return -1; }
      i += 4;
      if (cp >= 55296 && cp < 56320) {
        if (i + 6 > n || mem[src + i] != 92 || mem[src + i + 1] != 117) { return -1; }
        let lo = hex4(src + i + 2);
        if (lo < 56320 || lo > 57343) { return -1; }
        i += 6;
        cp = 65536 + ((cp - 55296) << 10) + (lo - 56320);
      } else if (cp >= 56320 && cp < 57344) { return -1; }
      w += put_utf8(dst + w, cp);
    }
    else { return -1; }
  }
  return w;
}
