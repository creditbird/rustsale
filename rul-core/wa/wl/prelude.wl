// shared helpers (textually included into each module). Regions mem/io/aux must be declared by the including module.
const WA_OK = 0;
const WA_ERR_ARG = -1;
const WA_ERR_BOUNDS = -2;
const WA_ERR_CRYPTO = -3;
const WA_ERR_AUTH = -4;
const WA_ERR_RAND = -5;
const WA_ERR_ZLIB = -6;
const WA_ERR_TOO_BIG = -7;
const WA_ERR_PROTO = -8;
const WA_ERR_STATE = -9;
const WA_ERR_CERT = -10;
const WA_ERR_FRAME = -11;
const WA_ERR_COUNTER = -12;
const WA_ERR_BIN = -13;
const WA_ERR_DEPTH = -14;
const WA_ERR_LEFTOVER = -15;
const WA_ERR_TRUNC = -16;
const WA_ERR_TOKEN = -17;
const WA_ERR_JID = -18;
const WA_ERR_UTF8 = -19;
const WA_ERR_NOMEM = -20;
const WA_ERR_EXPIRED = -21;
const WA_ERR_ZERO = -22;

func sp_off(s) { return s >> 32; }
func sp_len(s) { return s & 0xFFFFFFFF; }
func sp_mk(o, l) { return (o << 32) | l; }

func ld16be(o) { return (mem[o] << 8) | mem[o + 1]; }
func ld32be(o) { return (mem[o] << 24) | (mem[o + 1] << 16) | (mem[o + 2] << 8) | mem[o + 3]; }
func ld32le(o) { return mem[o] | (mem[o + 1] << 8) | (mem[o + 2] << 16) | (mem[o + 3] << 24); }
func ld64le(o) { return ld32le(o) | (ld32le(o + 4) << 32); }
func ld64be(o) { return (ld32be(o) << 32) | ld32be(o + 4); }
func st16be(o, v) { mem[o] = (v >> 8) & 255; mem[o + 1] = v & 255; return 0; }
func st32be(o, v) { mem[o] = (v >> 24) & 255; mem[o + 1] = (v >> 16) & 255; mem[o + 2] = (v >> 8) & 255; mem[o + 3] = v & 255; return 0; }
func st32le(o, v) { mem[o] = v & 255; mem[o + 1] = (v >> 8) & 255; mem[o + 2] = (v >> 16) & 255; mem[o + 3] = (v >> 24) & 255; return 0; }
func st64le(o, v) { st32le(o, v & 0xFFFFFFFF); st32le(o + 4, (v >> 32) & 0xFFFFFFFF); return 0; }
func st64be(o, v) { st32be(o, (v >> 32) & 0xFFFFFFFF); st32be(o + 4, v & 0xFFFFFFFF); return 0; }

func cpy(dst, src, n) { let i = 0; while (i < n) { mem[dst + i] = mem[src + i]; i += 1; } return 0; }
func cpyr(dst, src, n) { let i = n; while (i > 0) { i -= 1; mem[dst + i] = mem[src + i]; } return 0; }
func zero(off, n) { let i = 0; while (i < n) { mem[off + i] = 0; i += 1; } return 0; }
func ceq(a, b, n) { let i = 0; let d = 0; while (i < n) { d |= mem[a + i] ^ mem[b + i]; i += 1; } return d == 0; }
func io2mem(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = io[o + i]; i += 1; } return 0; }
func mem2io(o, src, n) { let i = 0; while (i < n) { io[o + i] = mem[src + i]; i += 1; } return 0; }
func aux2mem(dst, o, n) { let i = 0; while (i < n) { mem[dst + i] = aux[o + i]; i += 1; } return 0; }
func mem2aux(o, src, n) { let i = 0; while (i < n) { aux[o + i] = mem[src + i]; i += 1; } return 0; }
func zio(o, n) { let i = 0; while (i < n) { io[o + i] = 0; i += 1; } return 0; }
func zaux(o, n) { let i = 0; while (i < n) { aux[o + i] = 0; i += 1; } return 0; }
// true when [o, o+n) lies inside the mem region (overflow-safe: o and n are checked separately)
func range_ok(o, n) {
  if (o < 0 || n < 0) { return 0; }
  let ml = region_len(mem);
  if (ltu(ml, o)) { return 0; }
  if (ltu(ml - o, n)) { return 0; }
  return 1;
}
func ensure_mem(n) {
  let cur = region_len(mem);
  if (n > 167772160) { return WA_ERR_NOMEM; }
  if (n > cur) { let d = n - cur; region_grow(mem, d); if (region_len(mem) < n) { return WA_ERR_NOMEM; } }
  return 0;
}
func ensure_io(n) {
  let cur = region_len(io);
  if (n > 67108864) { return WA_ERR_NOMEM; }
  if (n > cur) { let d = n - cur; region_grow(io, d); if (region_len(io) < n) { return WA_ERR_NOMEM; } }
  return 0;
}
