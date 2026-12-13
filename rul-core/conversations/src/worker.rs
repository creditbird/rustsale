//! RS-V4 #157 (spike): `rustsale-rul-worker`, a stdio executable that serves the Rul core to a
//! pure-TSX NSH app over NDJSON (one JSON object per line, no network port).
//!
//! * request  `{"id": <number|string|null>, "op": "<name>", "args": {..}}\n` on stdin;
//! * response `{"id": <same>, "ok": <value>}\n` or `{"id": <same>, "err": <value>}\n` on stdout.
//!
//! The worker is one generated module (`cap STDIO|DIVERGE|FFI`): the `conversations` normalizers
//! and the `db` (SQLite) operations are built into it with their C exports turned off, plus a
//! read loop that splits stdin into lines and dispatches each one. See
//! `docs/v4/WORKER_PROTOCOL.md`.
//!
//! Routing: `ping` is answered by the loop; `conv.normalize` passes `args` to the channel
//! normalizer (dispatch on `args.channel`); `db.*` goes to the `db` entry and every other op to the
//! `crm` entry (`leads.page`, `leads.get`, `util.lower`, ...), with `op` spliced into `args`.

use crate::db::{declare_db, define_db, HT, HT_GEN, HT_WORDS, MAX_HANDLES};
use crate::gen::{base_with, IN, JSRC, OUT};
use crate::ir::{Elem, Fb, Fid, IrError, Module, Region, V};
use crate::ops::{define_io, define_normalize, helpers};
use crate::rt::{build, eq_lit, key, keyp, kind, sget, starts_lit, Rt, MAX_SRC_PARSE};

type R<T> = Result<T, IrError>;

/// Path of the generated module, relative to the repository root. Committed like `db.rls`, so
/// building the worker needs only the `rul` CLI (`scripts/v4/build-rul-worker.sh`).
pub const RLS_PATH: &str = "rul-core/src/rustsale_worker.rls";

/// Line buffer (stdin bytes).
const LB: u8 = 7;
/// Reply buffer (one response line).
const WB: u8 = 8;
/// Worker state words (survive across requests, unlike `ST`).
const WS: u8 = 9;

/// Longest request line (bytes, without `\n`). The JSON parser takes at most 512 KiB anyway.
pub const LB_CAP: i64 = 1_048_576;
/// Reply buffer: the 1,000,000-byte `OUT` plus the envelope.
const WB_CAP: i64 = 1_048_576;
/// `OUT` capacity (the generated entries treat `rlen(OUT)` as the caller's buffer size).
const OUT_CAP: i64 = 1_000_000;
/// Bytes asked per `read(2)`.
const READ_CHUNK: i64 = 65_536;
/// Longest accepted `id` (raw JSON text).
const ID_MAX: i64 = 128;
const WS_WORDS: i64 = 16;

const S_FILL: i64 = 0;
const S_START: i64 = 1;
const S_SKIP: i64 = 2;
const S_WCUR: i64 = 3;

/// Worker-level error codes (the module codes -100..-105 pass through unchanged).
pub const E_INVALID: i64 = -100;
/// Reply did not fit `OUT`.
pub const E_OUT_TOO_SMALL: i64 = -102;
/// Unknown op.
pub const E_UNSUPPORTED: i64 = -104;
/// Request line of [`LB_CAP`] bytes or more (lines over [`MAX_SRC_PARSE`] get [`E_INVALID`]).
pub const E_LINE_TOO_LONG: i64 = -106;
/// `id` is not a number, string or null, or is longer than 128 bytes.
pub const E_BAD_ID: i64 = -107;

const MESSAGES: &[(i64, &str)] = &[
    (E_INVALID, "invalid request"),
    (E_OUT_TOO_SMALL, "reply larger than 1000000 bytes"),
    (-103, "request needs more scratch memory than allowed"),
    (E_UNSUPPORTED, "unsupported op"),
    (-105, "database error while writing the result"),
    (E_LINE_TOO_LONG, "request line of 1048576 bytes or more"),
    (
        E_BAD_ID,
        "id must be a number, string or null (max 128 bytes)",
    ),
];

#[derive(Clone, Copy)]
struct W {
    rt: Rt,
    begin: Fid,
    conv: Fid,
    db: Fid,
    crm: Fid,
    copy_lb_lb: Fid,
    copy_lb_in: Fid,
    copy_src_in: Fid,
    copy_src_wb: Fid,
    copy_out_wb: Fid,
    w_i64: Fid,
    w_err: Fid,
    flush: Fid,
    handle: Fid,
    main: Fid,
}

/// Appends a literal to the reply buffer (inline stores).
fn wlit(f: &mut Fb<'_>, s: &str) {
    let cur = f.ld64k(WS, S_WCUR);
    for (i, b) in s.bytes().enumerate() {
        let idx = f.addk(cur, i as i64);
        let v = f.c(i64::from(b));
        f.st8(WB, idx, v);
    }
    let end = f.addk(cur, s.len() as i64);
    f.st64k(WS, S_WCUR, end);
}

/// Appends `src[off..off+len)` at the reply cursor through `copy` and advances it.
fn wcopy(f: &mut Fb<'_>, copy: Fid, off: V, len: V) -> R<()> {
    let cur = f.ld64k(WS, S_WCUR);
    f.call(copy, &[cur, off, len])?;
    let end = f.add(cur, len);
    f.st64k(WS, S_WCUR, end);
    Ok(())
}

/// `(dst_off, src_off, len) -> 0`: forward byte copy `src -> dst` (safe for `dst <= src` inside
/// one region).
fn define_copy(m: &mut Module, fid: Fid, src: u8, dst: u8) -> R<()> {
    m.define(fid, |f| {
        let d0 = f.param(0);
        let s0 = f.param(1);
        let n = f.param(2);
        let i = f.vark(0)?;
        f.forever(|f, lp| {
            let iv = f.get(i);
            let nv = f.get(n);
            let done = f.ge(iv, nv);
            f.break_if(lp, done)?;
            let sv = f.get(s0);
            let si = f.add(sv, iv);
            let b = f.ld8(src, si);
            let dv = f.get(d0);
            let di = f.add(dv, iv);
            f.st8(dst, di, b);
            f.inc(i, 1);
            Ok(())
        })?;
        Ok(f.c(0))
    })
}

/// Builds the worker module.
///
/// # Errors
/// Builder errors.
pub fn module() -> R<Module> {
    module_with_initial_gen(0)
}

/// Builds the worker module with every handle-table slot pre-seeded to `initial_gen`
/// (`0..=HANDLE_GEN_MASK`). Production uses `0` via [`module`] (emitting no extra instructions);
/// tests use a value near [`crate::db::HANDLE_GEN_MASK`] to exercise slot retirement without
/// half a billion real opens.
///
/// # Errors
/// Builder errors.
pub fn module_with_initial_gen(initial_gen: i64) -> R<Module> {
    let mut m = Module::new();
    m.cap("STDIO|DIVERGE|FFI");
    m.reserve_proof_one();
    m.header("RS-V4 #157 spike: rustsale-rul-worker (NDJSON over stdio). Generated by gen-worker;");
    m.header("do not edit. Protocol: docs/v4/WORKER_PROTOCOL.md.");
    let j = base_with(&mut m, false);
    for (slot, hi, elem) in [
        (LB, LB_CAP, Elem::U8),
        (WB, WB_CAP, Elem::U8),
        (WS, WS_WORDS, Elem::I64),
        (HT, HT_WORDS, Elem::I64),
    ] {
        m.region(Region {
            slot,
            lo: 0,
            hi,
            elem,
            import: None,
            leased: false,
        });
    }
    let rt = build(&mut m, j)?;
    let d = declare_db(&mut m, rt)
        .with_handle_table(&mut m)
        .with_path_confinement(&mut m);
    let io = define_io(&mut m, &rt)?;
    let hx = helpers(&mut m, &rt)?;
    let conv = define_normalize(&mut m, &rt, io, &hx, None)?;
    let (db, crm) = define_db(&mut m, &d, io, false)?;

    let w = W {
        rt,
        begin: io.begin,
        conv,
        db,
        crm,
        copy_lb_lb: m.declare("w_copy_lb_lb", 3, "(dst, src, len) -> 0; LB -> LB"),
        copy_lb_in: m.declare("w_copy_lb_in", 3, "(dst, src, len) -> 0; LB -> IN"),
        copy_src_in: m.declare("w_copy_src_in", 3, "(dst, src, len) -> 0; json.src -> IN"),
        copy_src_wb: m.declare("w_copy_src_wb", 3, "(dst, src, len) -> 0; json.src -> WB"),
        copy_out_wb: m.declare("w_copy_out_wb", 3, "(dst, src, len) -> 0; OUT -> WB"),
        w_i64: m.declare("w_i64", 1, "(v) -> 0; appends v in decimal to WB"),
        w_err: m.declare(
            "w_err",
            1,
            "(code) -> 0; appends \"err\":{code,message}} and the newline",
        ),
        flush: m.declare(
            "w_flush",
            0,
            "() -> 0; writes WB to stdout (exit 3 on a closed pipe)",
        ),
        handle: m.declare(
            "w_handle",
            2,
            "(off, len) -> 0; serves one request line of LB",
        ),
        main: m.declare("w_main", 0, "() -> exit; the read loop"),
    };
    define_copy(&mut m, w.copy_lb_lb, LB, LB)?;
    define_copy(&mut m, w.copy_lb_in, LB, IN)?;
    define_copy(&mut m, w.copy_src_in, JSRC, IN)?;
    define_copy(&mut m, w.copy_src_wb, JSRC, WB)?;
    define_copy(&mut m, w.copy_out_wb, OUT, WB)?;
    define_w_i64(&mut m, w.w_i64)?;
    define_w_err(&mut m, &w)?;
    define_flush(&mut m, w.flush)?;
    define_handle(&mut m, &w)?;
    define_main(&mut m, &w, initial_gen)?;
    Ok(m)
}

fn define_w_i64(m: &mut Module, fid: Fid) -> R<()> {
    m.define(fid, |f| {
        let v = f.param(0);
        let x = f.get(v);
        let neg = f.ltk(x, 0);
        f.if_(neg, |f| {
            wlit(f, "-");
            let z = f.c(0);
            let x = f.get(v);
            let p = f.sub(z, x);
            f.set(v, p);
            Ok(())
        })?;
        // Digit count.
        let x = f.get(v);
        let t = f.var(x)?;
        let nd = f.vark(1)?;
        f.loop_(20, |f, lp| {
            let tv = f.get(t);
            let q = f.divk(tv, 10);
            f.set(t, q);
            let done = f.eqk(q, 0);
            f.break_if(lp, done)?;
            f.inc(nd, 1);
            Ok(())
        })?;
        let cur = f.ld64k(WS, S_WCUR);
        let n = f.get(nd);
        let last = f.add(cur, n);
        let last = f.addk(last, -1);
        let pos = f.var(last)?;
        f.loop_(20, |f, lp| {
            let xv = f.get(v);
            let r = f.remk(xv, 10);
            let ch = f.addk(r, 48);
            let p = f.get(pos);
            f.st8(WB, p, ch);
            let q = f.divk(xv, 10);
            f.set(v, q);
            f.inc(pos, -1);
            let done = f.eqk(q, 0);
            f.break_if(lp, done)?;
            Ok(())
        })?;
        let end = f.add(cur, n);
        f.st64k(WS, S_WCUR, end);
        Ok(f.c(0))
    })
}

fn define_w_err(m: &mut Module, w: &W) -> R<()> {
    let w = *w;
    m.define(w.w_err, |f| {
        let code = f.param(0);
        wlit(f, "\"err\":{\"code\":");
        let c = f.get(code);
        f.call(w.w_i64, &[c])?;
        wlit(f, ",\"message\":\"");
        let done = f.vark(0)?;
        for (k, msg) in MESSAGES {
            let c = f.get(code);
            let hit = f.eqk(c, *k);
            f.if_(hit, |f| {
                wlit(f, msg);
                f.setk(done, 1);
                Ok(())
            })?;
        }
        let d = f.get(done);
        let miss = f.eqk(d, 0);
        f.if_(miss, |f| {
            wlit(f, "error");
            Ok(())
        })?;
        wlit(f, "\"}}\n");
        Ok(f.c(0))
    })
}

fn define_flush(m: &mut Module, fid: Fid) -> R<()> {
    m.define(fid, |f| {
        let n = f.ld64k(WS, S_WCUR);
        let pos = f.vark(0)?;
        f.forever(|f, lp| {
            let p = f.get(pos);
            let done = f.ge(p, n);
            f.break_if(lp, done)?;
            let one = f.c(1);
            let left = f.sub(n, p);
            let wr = f.sys_write(one, WB, p, left);
            let bad = f.lek(wr, 0);
            f.if_(bad, |f| {
                // The reader is gone (app exited): nothing left to serve.
                let c = f.c(3);
                f.sys_exit(c);
                Ok(())
            })?;
            let p = f.get(pos);
            let np = f.add(p, wr);
            f.set(pos, np);
            Ok(())
        })?;
        let z = f.c(0);
        f.st64k(WS, S_WCUR, z);
        Ok(f.c(0))
    })
}

/// Writes the error for `code` and flushes; returns from the current function.
fn fail(f: &mut Fb<'_>, w: &W, code: i64) -> R<()> {
    let c = f.c(code);
    f.call(w.w_err, &[c])?;
    f.call(w.flush, &[])?;
    f.retk(0);
    Ok(())
}

#[allow(clippy::too_many_lines)]
fn define_handle(m: &mut Module, w: &W) -> R<()> {
    let w = *w;
    let rt = w.rt;
    m.define(w.handle, |f| {
        let off = f.param(0);
        let len = f.param(1);
        let z = f.c(0);
        f.st64k(WS, S_WCUR, z);
        // Longer than the JSON parser takes: reject before `IN` (1,000,000 bytes) would trap.
        let l = f.get(len);
        let huge = f.gtk(l, MAX_SRC_PARSE);
        f.if_(huge, |f| {
            wlit(f, "{\"id\":null,");
            fail(f, &w, E_INVALID)
        })?;
        // Request line -> IN, then the shared `begin` parses it into the JSON tape.
        let l = f.get(len);
        f.rnew(IN, Elem::U8, l);
        let z = f.c(0);
        let o = f.get(off);
        let l = f.get(len);
        f.call(w.copy_lb_in, &[z, o, l])?;
        let ok = f.call(w.begin, &[])?;
        let bad = f.eqk(ok, 0);
        f.if_(bad, |f| {
            wlit(f, "{\"id\":null,");
            fail(f, &w, E_INVALID)
        })?;
        // id: copied verbatim (strings with their quotes and escapes).
        wlit(f, "{\"id\":");
        let root = f.c(0);
        let idn = key(f, &rt, root, "id")?;
        let absent = f.ltk(idn, 0);
        f.if_else(
            absent,
            |f| {
                wlit(f, "null");
                Ok(())
            },
            |f| {
                let k = kind(f, &rt, idn)?;
                let io = f.call(rt.j.off, &[idn])?;
                let il = f.call(rt.j.len, &[idn])?;
                let s_off = f.var(io)?;
                let s_len = f.var(il)?;
                let is_str = f.eqk(k, 5);
                f.if_(is_str, |f| {
                    let a = f.addk(io, -1);
                    f.set(s_off, a);
                    let b = f.addk(il, 2);
                    f.set(s_len, b);
                    Ok(())
                })?;
                let is_num = f.eqk(k, 4);
                let is_null = f.eqk(k, 1);
                let okk = f.mor(is_str, is_num);
                let okk = f.mor(okk, is_null);
                let sl = f.get(s_len);
                let short = f.lek(sl, ID_MAX);
                let good = f.mand(okk, short);
                let badid = f.not(good);
                f.if_(badid, |f| {
                    wlit(f, "null,");
                    fail(f, &w, E_BAD_ID)
                })?;
                let so = f.get(s_off);
                let sl = f.get(s_len);
                wcopy(f, w.copy_src_wb, so, sl)
            },
        )?;
        wlit(f, ",");
        // op: a string.
        let root = f.c(0);
        let opn = key(f, &rt, root, "op")?;
        let has_op = f.gek(opn, 0);
        f.if_else(
            has_op,
            |f| {
                let k = kind(f, &rt, opn)?;
                let not_str = f.nek(k, 5);
                f.if_(not_str, |f| fail(f, &w, E_INVALID))
            },
            |f| fail(f, &w, E_INVALID),
        )?;
        // args: an object or absent (= {}); `null` is rejected like any other non-object.
        let argn = keyp(f, &rt, root, "args")?;
        let a_off = f.vark(-1)?;
        let a_len = f.vark(0)?;
        let a_size = f.vark(0)?;
        let has_args = f.gek(argn, 0);
        f.if_(has_args, |f| {
            let k = kind(f, &rt, argn)?;
            let not_obj = f.nek(k, 7);
            f.if_(not_obj, |f| fail(f, &w, E_INVALID))?;
            let o = f.call(rt.j.off, &[argn])?;
            f.set(a_off, o);
            let l = f.call(rt.j.len, &[argn])?;
            f.set(a_len, l);
            let s = f.call(rt.j.size, &[argn])?;
            f.set(a_size, s);
            Ok(())
        })?;
        let op = sget(f, &rt, root, "op")?;
        // ---- ping ---------------------------------------------------------------------------
        let is_ping = eq_lit(f, &rt, op, "ping")?;
        f.if_(is_ping, |f| {
            wlit(f, "\"ok\":\"pong\"}\n");
            f.call(w.flush, &[])?;
            f.retk(0);
            Ok(())
        })?;
        // ---- conv.normalize: IN = args ------------------------------------------------------
        let is_conv = eq_lit(f, &rt, op, "conv.normalize")?;
        let target = f.vark(0)?;
        f.if_else(
            is_conv,
            |f| {
                let hs = f.get(a_size);
                let empty = f.eqk(hs, 0);
                f.if_else(
                    empty,
                    |f| {
                        let two = f.c(2);
                        f.rnew(IN, Elem::U8, two);
                        let z = f.c(0);
                        let ob = f.c(i64::from(b'{'));
                        f.st8(IN, z, ob);
                        let one = f.c(1);
                        let cb = f.c(i64::from(b'}'));
                        f.st8(IN, one, cb);
                        Ok(())
                    },
                    |f| {
                        let l = f.get(a_len);
                        f.rnew(IN, Elem::U8, l);
                        let z = f.c(0);
                        let o = f.get(a_off);
                        let l = f.get(a_len);
                        f.call(w.copy_src_in, &[z, o, l])?;
                        Ok(())
                    },
                )?;
                f.setk(target, 1);
                Ok(())
            },
            |f| {
                // db.* / everything else: IN = {"op":"<op>",<args members>}.
                let io = f.call(rt.j.off, &[opn])?;
                let il = f.call(rt.j.len, &[opn])?;
                let hs = f.get(a_size);
                let empty = f.eqk(hs, 0);
                let al = f.get(a_len);
                // 7 (`{"op":"`) + op + 1 (`"`) + (`}` | `,` + args[1..])
                let base_len = f.addk(il, 8);
                let total = f.var(base_len)?;
                f.if_else(
                    empty,
                    |f| {
                        f.inc(total, 1);
                        Ok(())
                    },
                    |f| {
                        let t = f.get(total);
                        let t = f.add(t, al);
                        f.set(total, t);
                        Ok(())
                    },
                )?;
                let t = f.get(total);
                f.rnew(IN, Elem::U8, t);
                for (i, b) in b"{\"op\":\"".iter().enumerate() {
                    let ix = f.c(i as i64);
                    let v = f.c(i64::from(*b));
                    f.st8(IN, ix, v);
                }
                let seven = f.c(7);
                f.call(w.copy_src_in, &[seven, io, il])?;
                let q = f.addk(il, 7);
                let qv = f.c(i64::from(b'"'));
                f.st8(IN, q, qv);
                let after = f.addk(il, 8);
                f.if_else(
                    empty,
                    |f| {
                        let cb = f.c(i64::from(b'}'));
                        f.st8(IN, after, cb);
                        Ok(())
                    },
                    |f| {
                        let comma = f.c(i64::from(b','));
                        f.st8(IN, after, comma);
                        let dst = f.addk(after, 1);
                        let ao = f.get(a_off);
                        let src = f.addk(ao, 1);
                        let al = f.get(a_len);
                        let n = f.addk(al, -1);
                        f.call(w.copy_src_in, &[dst, src, n])?;
                        Ok(())
                    },
                )?;
                let is_db = starts_lit(f, &rt, op, "db.")?;
                f.if_else(
                    is_db,
                    |f| {
                        f.setk(target, 2);
                        Ok(())
                    },
                    |f| {
                        f.setk(target, 3);
                        Ok(())
                    },
                )?;
                Ok(())
            },
        )?;
        // ---- call the entry (it re-parses IN) ----------------------------------------------
        let res = f.vark(0)?;
        for (code, fid) in [(1, w.conv), (2, w.db), (3, w.crm)] {
            let t = f.get(target);
            let hit = f.eqk(t, code);
            f.if_(hit, |f| {
                let r = f.call(fid, &[])?;
                f.set(res, r);
                Ok(())
            })?;
        }
        let n = f.get(res);
        let neg = f.ltk(n, 0);
        f.if_(neg, |f| {
            f.call(w.w_err, &[n])?;
            f.call(w.flush, &[])?;
            f.retk(0);
            Ok(())
        })?;
        let t = f.get(target);
        let wrap = f.eqk(t, 1);
        f.if_else(
            wrap,
            |f| {
                wlit(f, "\"ok\":");
                let z = f.c(0);
                wcopy(f, w.copy_out_wb, z, n)?;
                wlit(f, "}\n");
                Ok(())
            },
            |f| {
                // The db/crm entries already write {"ok":..} / {"err":..}: splice after `{`.
                let z = f.c(0);
                let b0 = f.ld8(OUT, z);
                let is_obj = f.eqk(b0, i64::from(b'{'));
                let long = f.gtk(n, 1);
                let good = f.mand(is_obj, long);
                let bad = f.not(good);
                f.if_(bad, |f| fail(f, &w, E_INVALID))?;
                let one = f.c(1);
                let rest = f.addk(n, -1);
                wcopy(f, w.copy_out_wb, one, rest)?;
                wlit(f, "\n");
                Ok(())
            },
        )?;
        f.call(w.flush, &[])?;
        Ok(f.c(0))
    })
}

fn define_main(m: &mut Module, w: &W, initial_gen: i64) -> R<()> {
    let w = *w;
    m.define(w.main, |f| {
        let c = f.c(LB_CAP);
        f.rnew(LB, Elem::U8, c);
        let c = f.c(WB_CAP);
        f.rnew(WB, Elem::U8, c);
        let c = f.c(OUT_CAP);
        f.rnew(OUT, Elem::U8, c);
        let c = f.c(WS_WORDS);
        f.rnew(WS, Elem::I64, c);
        let c = f.c(HT_WORDS);
        f.rnew(HT, Elem::I64, c);
        if initial_gen > 0 {
            let g = f.c(initial_gen);
            for slot in 0..MAX_HANDLES {
                f.st64k(HT, HT_GEN + slot, g);
            }
        }
        f.forever(|f, _lp| {
            // Compact: move the unfinished line to the front.
            let start = f.ld64k(WS, S_START);
            let fill = f.ld64k(WS, S_FILL);
            let moved = f.gtk(start, 0);
            f.if_(moved, |f| {
                let rem = f.sub(fill, start);
                let z = f.c(0);
                f.call(w.copy_lb_lb, &[z, start, rem])?;
                f.st64k(WS, S_FILL, rem);
                let z = f.c(0);
                f.st64k(WS, S_START, z);
                Ok(())
            })?;
            // A full buffer without a newline: reply once, then drop bytes up to the next `\n`.
            let fill = f.ld64k(WS, S_FILL);
            let full = f.gek(fill, LB_CAP);
            f.if_(full, |f| {
                let skip = f.ld64k(WS, S_SKIP);
                let first = f.eqk(skip, 0);
                f.if_(first, |f| {
                    wlit(f, "{\"id\":null,");
                    let c = f.c(E_LINE_TOO_LONG);
                    f.call(w.w_err, &[c])?;
                    f.call(w.flush, &[])?;
                    Ok(())
                })?;
                let one = f.c(1);
                f.st64k(WS, S_SKIP, one);
                let z = f.c(0);
                f.st64k(WS, S_FILL, z);
                Ok(())
            })?;
            let fill = f.ld64k(WS, S_FILL);
            let cap = f.c(LB_CAP);
            let room = f.sub(cap, fill);
            let want = f.var(room)?;
            let big = f.gtk(room, READ_CHUNK);
            f.if_(big, |f| {
                f.setk(want, READ_CHUNK);
                Ok(())
            })?;
            let fd = f.c(0);
            let wv = f.get(want);
            let n = f.sys_read(fd, LB, fill, wv);
            let eof = f.eqk(n, 0);
            f.if_(eof, |f| {
                // stdin closed: clean exit (a final line without `\n` is dropped).
                let z = f.c(0);
                f.sys_exit(z);
                Ok(())
            })?;
            let failed = f.ltk(n, 0);
            f.if_(failed, |f| {
                // read(2) failed: exit 4 so the client can tell it from a clean EOF.
                let c = f.c(4);
                f.sys_exit(c);
                Ok(())
            })?;
            let end = f.add(fill, n);
            f.for_range(fill, end, |f, i, _| {
                let iv = f.get(i);
                let b = f.ld8(LB, iv);
                let nl = f.eqk(b, 10);
                f.if_(nl, |f| {
                    let skip = f.ld64k(WS, S_SKIP);
                    let skipping = f.nek(skip, 0);
                    f.if_else(
                        skipping,
                        |f| {
                            let z = f.c(0);
                            f.st64k(WS, S_SKIP, z);
                            Ok(())
                        },
                        |f| {
                            let st = f.ld64k(WS, S_START);
                            let iv = f.get(i);
                            let l = f.sub(iv, st);
                            let lv = f.var(l)?;
                            // Strip one trailing `\r` (CRLF senders).
                            let has = f.gtk(l, 0);
                            f.if_(has, |f| {
                                let lst = f.addk(iv, -1);
                                let lb = f.ld8(LB, lst);
                                let cr = f.eqk(lb, 13);
                                f.if_(cr, |f| {
                                    f.inc(lv, -1);
                                    Ok(())
                                })?;
                                Ok(())
                            })?;
                            let l = f.get(lv);
                            let some = f.gtk(l, 0);
                            f.if_(some, |f| {
                                f.call(w.handle, &[st, l])?;
                                Ok(())
                            })?;
                            Ok(())
                        },
                    )?;
                    let iv = f.get(i);
                    let nx = f.addk(iv, 1);
                    f.st64k(WS, S_START, nx);
                    Ok(())
                })?;
                Ok(())
            })?;
            f.st64k(WS, S_FILL, end);
            // While skipping, everything before the next newline is dropped.
            let skip = f.ld64k(WS, S_SKIP);
            let skipping = f.nek(skip, 0);
            f.if_(skipping, |f| {
                let z = f.c(0);
                f.st64k(WS, S_FILL, z);
                f.st64k(WS, S_START, z);
                Ok(())
            })?;
            Ok(())
        })?;
        Ok(f.c(0))
    })
}
