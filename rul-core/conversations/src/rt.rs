//! Runtime library of the conversations module: output writer, bump-allocated strings, Unicode
//! `trim`, number / RFC 3339 helpers and the phone / JID helpers shared by every normalizer.
//!
//! Conventions (all Rul functions return one `i64`):
//! * a *string* `S` is `off | len << 32` into `json.out` (bytes `off..off+len`); `-1` is `None`;
//! * `json.out[0..KEY_SCRATCH)` is scratch for `obj_find_key` keys, strings are bump-allocated
//!   above it (`ST[W_BUMP]`), and the region is grown on demand up to [`J_MAX`];
//! * output bytes go to the caller buffer at `ST[W_OUT]`; overflow sets the sticky error
//!   [`ERR_OUT_TOO_SMALL`] and drops the byte;
//! * every loop is bounded by the length of the bytes it walks (at most [`LOOP_MAX`]).

use crate::gen::{Json, JOUT, JSRC, OUT, ST, ST_WORDS};
use crate::ir::{Elem, Fb, Fid, IrError, Lp, Module, LOOP_MAX, M, V};

type R<T> = Result<T, IrError>;

/// `ST` word: output cursor.
pub const W_OUT: i64 = 0;
/// `ST` word: sticky error code (0 = none).
pub const W_ERR: i64 = 1;
/// `ST` word: bump pointer in `json.out`.
pub const W_BUMP: i64 = 2;
/// `ST` word: host-provided `now` in Unix milliseconds.
pub const W_NOW: i64 = 3;
/// `ST` word: status of the last `parse_i64` / `parse_ts` (1 = ok).
pub const W_OK: i64 = 4;
/// First `ST` scratch word (decimal digits of `oi64`).
pub const W_DIG: i64 = 16;
/// Bytes of `json.out` reserved for `obj_find_key` keys.
pub const KEY_SCRATCH: i64 = 4096;
/// Hard cap of `json.out` (matches the `json_tape` region declaration).
pub const J_MAX: i64 = 4_194_304;
/// Largest document `json::parse` accepts.
pub const MAX_SRC_PARSE: i64 = 524_288;

/// Malformed request (not JSON, wrong shape, unknown `op`).
pub const ERR_INVALID_REQUEST: i64 = -100;
/// Caller output buffer too small.
pub const ERR_OUT_TOO_SMALL: i64 = -102;
/// Request needs more scratch memory than the module may use.
pub const ERR_UNSUPPORTED: i64 = -104;

/// `render_tpl` result: spintax nested deeper than [`TPL_MAX_DEPTH`].
pub const TPL_DEEP: i64 = -2;
/// `render_tpl` result: template or rendered text longer than [`TPL_MAX_LEN`] bytes.
pub const TPL_LONG: i64 = -3;
/// `render_tpl` result: the variables are not an object of strings.
pub const TPL_BADVARS: i64 = -4;
/// Longest template / rendered text `render_tpl` handles, in bytes.
pub const TPL_MAX_LEN: i64 = 8192;
/// Deepest `{..}` nesting `render_tpl` accepts.
pub const TPL_MAX_DEPTH: i64 = 8;

/// Ids of the runtime functions.
#[derive(Debug, Clone, Copy)]
#[allow(missing_docs)]
pub struct Rt {
    pub j: Json,
    pub err: Fid,
    pub bump: Fid,
    pub ob: Fid,
    pub ocd: Fid,
    pub os: Fid,
    pub osrc: Fid,
    pub oesc: Fid,
    pub ojs: Fid,
    pub onode: Fid,
    pub oi64: Fid,
    pub obool: Fid,
    pub key: Fid,
    pub str_of: Fid,
    pub load_bytes: Fid,
    pub load_in: Fid,
    pub load_s: Fid,
    pub ws_at: Fid,
    pub ws_before: Fid,
    pub trim: Fid,
    pub mem_cd: Fid,
    pub eq_cd: Fid,
    pub starts_cd: Fid,
    pub ends_cd: Fid,
    pub has_cd: Fid,
    pub eq: Fid,
    pub eq_ci: Fid,
    pub s_cd: Fid,
    pub sb_b: Fid,
    pub sb_s: Fid,
    pub sb_cd: Fid,
    pub src_s: Fid,
    pub starts_s: Fid,
    pub ends_s: Fid,
    pub upto: Fid,
    pub all_digits: Fid,
    pub cat: Fid,
    pub digits: Fid,
    pub lower: Fid,
    pub sb_num: Fid,
    pub scalar_str: Fid,
    pub val_str: Fid,
    pub parse_i64: Fid,
    pub val_u64: Fid,
    pub dig: Fid,
    pub days_from: Fid,
    pub ts_iso: Fid,
    pub now_iso: Fid,
    pub parse_ts: Fid,
    pub wa_ts: Fid,
    pub fb_ts: Fid,
    pub zalo_ts: Fid,
    pub e164: Fid,
    pub phone_digits: Fid,
    pub is_vn_mobile: Fid,
    pub zuid_valid: Fid,
    pub jid_to_phone: Fid,
    pub is_lid: Fid,
    pub lid_user: Fid,
    pub phone_to_jid: Fid,
    pub utf16_slice: Fid,
    pub lookup_digits: Fid,
    pub lead_match: Fid,
    pub render_tpl: Fid,
    pub tpl_get: Fid,
    pub tpl_spin: Fid,
}

// ---------------------------------------------------------------------------------------------
// Gen-time helpers (inline IR snippets).
// ---------------------------------------------------------------------------------------------

/// Reads parameter `i`.
pub fn arg(f: &mut Fb<'_>, i: u8) -> V {
    let p = f.param(i);
    f.get(p)
}

/// Offset part of a string.
pub fn soff(f: &mut Fb<'_>, s: V) -> V {
    f.andk(s, 0xffff_ffff)
}

/// Length part of a string.
pub fn slen(f: &mut Fb<'_>, s: V) -> V {
    f.shrk(s, 32)
}

/// Packs `off | len << 32`.
pub fn spack(f: &mut Fb<'_>, off: V, len: V) -> V {
    let l = f.shlk(len, 32);
    f.or(off, l)
}

/// `(offset, length)` of a constant as values.
pub fn kc(f: &mut Fb<'_>, s: &str) -> (V, V) {
    let c = f.cd(s);
    let a = f.c(c.off);
    let b = f.c(c.len);
    (a, b)
}

/// Writes a literal to the output.
///
/// # Errors
/// Builder errors.
pub fn lit(f: &mut Fb<'_>, rt: &Rt, s: &str) -> R<()> {
    let (a, b) = kc(f, s);
    f.call(rt.ocd, &[a, b])?;
    Ok(())
}

/// Writes a JSON string (or `null` when `s < 0`).
///
/// # Errors
/// Builder errors.
pub fn ojs(f: &mut Fb<'_>, rt: &Rt, s: V) -> R<()> {
    f.call(rt.ojs, &[s])?;
    Ok(())
}

/// Passes a node through verbatim (`null` when `idx < 0`).
///
/// # Errors
/// Builder errors.
pub fn onode(f: &mut Fb<'_>, rt: &Rt, idx: V) -> R<()> {
    f.call(rt.onode, &[idx])?;
    Ok(())
}

/// Writes `true` / `false` for a 0/1 value.
///
/// # Errors
/// Builder errors.
pub fn obool(f: &mut Fb<'_>, rt: &Rt, v: V) -> R<()> {
    f.call(rt.obool, &[v])?;
    Ok(())
}

/// Writes a JSON number.
///
/// # Errors
/// Builder errors.
pub fn oi64(f: &mut Fb<'_>, rt: &Rt, v: V) -> R<()> {
    f.call(rt.oi64, &[v])?;
    Ok(())
}

fn key_impl(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str, keep_null: i64) -> R<V> {
    let (a, b) = kc(f, name);
    let k = f.c(keep_null);
    f.call(rt.key, &[obj, a, b, k])
}

/// Value of `obj[name]` (`-1` when `obj` is not an object, the key is absent or the value null).
///
/// # Errors
/// Builder errors.
pub fn key(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    key_impl(f, rt, obj, name, 0)
}

/// Like [`key`] but a present `null` value is returned too (serde `Value::get`).
///
/// # Errors
/// Builder errors.
pub fn keyp(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    key_impl(f, rt, obj, name, 1)
}

/// serde `a.get(k1).or_else(|| a.get(k2))...`: first present key (null counts as present).
///
/// # Errors
/// Builder errors.
pub fn first_present(f: &mut Fb<'_>, rt: &Rt, obj: V, names: &[&str]) -> R<V> {
    let r = f.vark(-1)?;
    for n in names {
        let cur = f.get(r);
        let none = f.ltk(cur, 0);
        let name = *n;
        f.if_(none, |f| {
            let v = keyp(f, rt, obj, name)?;
            f.set(r, v);
            Ok(())
        })?;
    }
    Ok(f.get(r))
}

/// `str_of(idx)`: the string value of a node (`-1` unless it is a JSON string).
///
/// # Errors
/// Builder errors.
pub fn str_of(f: &mut Fb<'_>, rt: &Rt, idx: V) -> R<V> {
    f.call(rt.str_of, &[idx])
}

/// String value of `obj[name]`.
///
/// # Errors
/// Builder errors.
pub fn sget(f: &mut Fb<'_>, rt: &Rt, obj: V, name: &str) -> R<V> {
    let v = key(f, rt, obj, name)?;
    str_of(f, rt, v)
}

/// Mask: string `s` equals the literal.
///
/// # Errors
/// Builder errors.
pub fn eq_lit(f: &mut Fb<'_>, rt: &Rt, s: V, l: &str) -> R<M> {
    let (a, b) = kc(f, l);
    let r = f.call(rt.eq_cd, &[s, a, b])?;
    Ok(f.truthy(r))
}

/// Value: string `s` equals the literal (0/1).
///
/// # Errors
/// Builder errors.
pub fn eq_lit_v(f: &mut Fb<'_>, rt: &Rt, s: V, l: &str) -> R<V> {
    let (a, b) = kc(f, l);
    f.call(rt.eq_cd, &[s, a, b])
}

/// Copies a literal into a new string.
///
/// # Errors
/// Builder errors.
pub fn s_lit(f: &mut Fb<'_>, rt: &Rt, l: &str) -> R<V> {
    let (a, b) = kc(f, l);
    f.call(rt.s_cd, &[a, b])
}

/// Node kind (`json::node_kind`).
///
/// # Errors
/// Builder errors.
pub fn kind(f: &mut Fb<'_>, rt: &Rt, idx: V) -> R<V> {
    f.call(rt.j.kind, &[idx])
}

/// Mask: `a && b` on 0/1 values.
pub fn both(f: &mut Fb<'_>, a: V, b: V) -> M {
    let x = f.truthy(a);
    let y = f.truthy(b);
    f.mand(x, y)
}

/// Iterates the elements of array node `arr` (no-op unless it is an array).
///
/// # Errors
/// Builder / body errors.
pub fn for_each(
    f: &mut Fb<'_>,
    rt: &Rt,
    arr: V,
    body: impl FnOnce(&mut Fb<'_>, V, V) -> R<()>,
) -> R<()> {
    let n = f.vark(0)?;
    let ok = f.gek(arr, 0);
    f.if_(ok, |f| {
        let k = kind(f, rt, arr)?;
        let is_arr = f.eqk(k, 6);
        f.if_(is_arr, |f| {
            let sz = f.call(rt.j.size, &[arr])?;
            f.set(n, sz);
            Ok(())
        })
    })?;
    let z = f.c(0);
    let nv = f.get(n);
    let cur = f.vark(-1)?;
    f.for_range(z, nv, |f, i, _| {
        let iv = f.get(i);
        let first = f.eqk(iv, 0);
        // The first element follows its array node; later ones are the previous one's `next`.
        f.if_else(
            first,
            |f| {
                let e = f.addk(arr, 1);
                f.set(cur, e);
                Ok(())
            },
            |f| {
                let p = f.get(cur);
                let e = f.call(rt.j.next, &[p])?;
                f.set(cur, e);
                Ok(())
            },
        )?;
        let e = f.get(cur);
        body(f, iv, e)
    })
}

// ---------------------------------------------------------------------------------------------
// Declarations.
// ---------------------------------------------------------------------------------------------

/// Declares and defines the runtime.
///
/// # Errors
/// Builder errors.
pub fn build(m: &mut Module, j: Json) -> R<Rt> {
    let rt = Rt {
        j,
        err: m.declare("err", 1, "(code) -> 0; keeps the first error"),
        bump: m.declare("bump", 1, "(n) -> off; reserves n bytes in json.out"),
        ob: m.declare("ob", 1, "(byte) -> 0; appends to the output"),
        ocd: m.declare("ocd", 2, "(cd_off, cd_len) -> 0; writes a constant"),
        os: m.declare("os", 1, "(S) -> 0; writes string bytes raw"),
        osrc: m.declare("osrc", 2, "(off, len) -> 0; copies json.src bytes"),
        oesc: m.declare("oesc", 1, "(byte) -> 0; writes one byte JSON-escaped"),
        ojs: m.declare("ojs", 1, "(S) -> 0; writes a JSON string or null"),
        onode: m.declare("onode", 1, "(idx) -> 0; passes a JSON node through or null"),
        oi64: m.declare("oi64", 1, "(v) -> 0; writes a decimal number"),
        obool: m.declare("obool", 1, "(v) -> 0; writes true/false"),
        key: m.declare("key", 4, "(obj, cd_off, cd_len, keep_null) -> idx or -1"),
        str_of: m.declare("str_of", 1, "(idx) -> S or -1; unescapes a JSON string"),
        load_bytes: m.declare("load_bytes", 1, "(n) -> 1/0; parses json.src[0..n]"),
        load_in: m.declare(
            "load_in",
            0,
            "() -> 1/0; copies the input to json.src and parses",
        ),
        load_s: m.declare("load_s", 1, "(S) -> 1/0; parses a string as a new document"),
        ws_at: m.declare(
            "ws_at",
            2,
            "(pos, end) -> byte length of a White_Space char at pos",
        ),
        ws_before: m.declare(
            "ws_before",
            2,
            "(start, pos) -> byte length of a White_Space char ending at pos",
        ),
        trim: m.declare("trim", 1, "(S) -> S; str::trim"),
        mem_cd: m.declare("mem_cd", 3, "(off, cd_off, cd_len) -> 1/0"),
        eq_cd: m.declare("eq_cd", 3, "(S, cd_off, cd_len) -> 1/0"),
        starts_cd: m.declare("starts_cd", 3, "(S, cd_off, cd_len) -> 1/0"),
        ends_cd: m.declare("ends_cd", 3, "(S, cd_off, cd_len) -> 1/0"),
        has_cd: m.declare("has_cd", 3, "(S, cd_off, cd_len) -> 1/0; contains"),
        eq: m.declare("eq", 2, "(A, B) -> 1/0"),
        eq_ci: m.declare("eq_ci", 2, "(A, B) -> 1/0; eq_ignore_ascii_case"),
        s_cd: m.declare("s_cd", 2, "(cd_off, cd_len) -> S"),
        sb_b: m.declare("sb_b", 1, "(byte) -> 0; appends a byte to the open string"),
        sb_s: m.declare("sb_s", 1, "(S) -> 0; appends a string to the open string"),
        sb_cd: m.declare(
            "sb_cd",
            2,
            "(cd_off, cd_len) -> 0; appends a constant to the open string",
        ),
        src_s: m.declare("src_s", 2, "(off, len) -> S; copies json.src bytes"),
        starts_s: m.declare("starts_s", 2, "(A, B) -> 1/0; A starts with B"),
        ends_s: m.declare("ends_s", 2, "(A, B) -> 1/0; A ends with B"),
        upto: m.declare(
            "upto",
            2,
            "(S, byte) -> S; prefix before the first byte (str::split(..).next())",
        ),
        all_digits: m.declare("all_digits", 1, "(S) -> 1/0; every byte is an ASCII digit"),
        cat: m.declare("cat", 2, "(A, B) -> S"),
        digits: m.declare("digits", 1, "(S) -> S; ASCII digits only"),
        lower: m.declare("lower", 1, "(S) -> S; ASCII lowercase"),
        sb_num: m.declare("sb_num", 2, "(v, width) -> 0; appends zero-padded digits"),
        scalar_str: m.declare("scalar_str", 1, "(idx) -> S; trimmed string or number text"),
        val_str: m.declare("val_str", 1, "(idx) -> S; string or number text"),
        parse_i64: m.declare("parse_i64", 1, "(S) -> v; str::parse::<i64>, ST[W_OK]"),
        val_u64: m.declare(
            "val_u64",
            2,
            "(idx, allow_str) -> v or -1; Value::as_u64, optionally a trimmed string",
        ),
        dig: m.declare(
            "dig",
            2,
            "(pos, n) -> n ASCII digits at json.out[pos] or -1",
        ),
        days_from: m.declare("days_from", 3, "(y, m, d) -> days since 1970-01-01"),
        ts_iso: m.declare("ts_iso", 1, "(ms) -> S YYYY-MM-DDTHH:MM:SS.mmmZ or -1"),
        now_iso: m.declare("now_iso", 0, "() -> S for the host-provided now"),
        parse_ts: m.declare(
            "parse_ts",
            2,
            "(S, meta_form) -> ms; RFC 3339 (+ %Y-%m-%dT%H:%M:%S%z)",
        ),
        wa_ts: m.declare(
            "wa_ts",
            1,
            "(S) -> S; WhatsAppNormalizer::normalize_iso_timestamp",
        ),
        fb_ts: m.declare(
            "fb_ts",
            1,
            "(S) -> S; FacebookNormalizer::normalize_iso_timestamp",
        ),
        zalo_ts: m.declare("zalo_ts", 1, "(S) -> S; zalo provider_time"),
        e164: m.declare(
            "e164",
            2,
            "(S, country S|-1) -> S or -1; phone::normalize_e164",
        ),
        phone_digits: m.declare(
            "phone_digits",
            1,
            "(S) -> S; commands::normalize_phone_digits",
        ),
        is_vn_mobile: m.declare("is_vn_mobile", 1, "(S) -> 1/0"),
        zuid_valid: m.declare(
            "zuid_valid",
            1,
            "(S|-1) -> 1/0; sanitize_valid_zalo_uid(..).is_some()",
        ),
        jid_to_phone: m.declare("jid_to_phone", 1, "(S) -> S or -1"),
        is_lid: m.declare("is_lid", 1, "(S) -> 1/0"),
        lid_user: m.declare("lid_user", 1, "(S) -> S or -1"),
        phone_to_jid: m.declare("phone_to_jid", 1, "(S) -> S"),
        utf16_slice: m.declare("utf16_slice", 3, "(S, start, len) -> S or -1"),
        lookup_digits: m.declare("lookup_digits", 1, "(S) -> S or -1"),
        lead_match: m.declare(
            "lead_match",
            3,
            "(lead_digits, lead_e164|-1, target) -> 1/0",
        ),
        // `tpl_get` and `tpl_spin` come first: a function may only call lower function ids
        // (a forward call needs `CAP_DIVERGE`, which this `cap NONE` module does not have).
        tpl_get: m.declare(
            "tpl_get",
            2,
            "(vars node|-1, token S) -> value node or -1; last case-insensitive key match",
        ),
        tpl_spin: m.declare(
            "tpl_spin",
            3,
            "(off, n, seed) -> n'; resolves `{a|b}` in json.out[off..off+n) in place",
        ),
        render_tpl: m.declare(
            "render_tpl",
            3,
            "(tpl S|-1, vars node|-1, seed) -> S | -1 | -2 deep | -3 long | -4 bad vars; \
             `[key]` substitution then `{a|b}` spintax, as the v3 campaign renderer",
        ),
    };
    define_core(m, &rt)?;
    define_strings(m, &rt)?;
    define_time(m, &rt)?;
    define_phone(m, &rt)?;
    define_tpl(m, &rt)?;
    Ok(rt)
}

// ---------------------------------------------------------------------------------------------
// Core: errors, memory, output, document access.
// ---------------------------------------------------------------------------------------------

/// Ends the current output function with the sticky [`ERR_OUT_TOO_SMALL`] when `len` bytes
/// cannot fit in the rest of the caller buffer, or are more than one bounded loop may walk.
///
/// QA B1 of PR #247: without it a string over [`LOOP_MAX`] bytes ran the byte loop of
/// `os` / `ojs` past its `loop_bound` proof, a runtime trap (exit 70) that killed the worker.
fn out_room_or_fail(f: &mut Fb<'_>, rt: &Rt, len: V) -> R<()> {
    let pos = f.ld64k(ST, W_OUT);
    let cap = f.rlen(OUT);
    let room = f.sub(cap, pos);
    let short = f.gt(len, room);
    let long = f.gek(len, LOOP_MAX);
    let over = f.mor(short, long);
    f.if_(over, |f| {
        let c = f.c(ERR_OUT_TOO_SMALL);
        f.call(rt.err, &[c])?;
        f.retk(0);
        Ok(())
    })
}

fn define_core(m: &mut Module, rt: &Rt) -> R<()> {
    m.define(rt.err, |f| {
        let code = arg(f, 0);
        let e = f.ld64k(ST, W_ERR);
        let none = f.eqk(e, 0);
        f.if_(none, |f| {
            f.st64k(ST, W_ERR, code);
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.bump, |f| {
        let n = arg(f, 0);
        let off = f.ld64k(ST, W_BUMP);
        let need = f.add(off, n);
        let over = f.gtk(need, J_MAX);
        f.if_(over, |f| {
            let c = f.c(ERR_UNSUPPORTED);
            f.call(rt.err, &[c])?;
            // `off >= J_MAX - n` here, so `0..n` is inside the region: the bytes are scratch.
            f.retk(0);
            Ok(())
        })?;
        let len = f.rlen(JOUT);
        let short = f.gt(need, len);
        f.if_(short, |f| {
            let d0 = f.sub(need, len);
            let d = f.var(d0)?;
            let dv = f.get(d);
            let small = f.ltk(dv, 4096);
            f.if_(small, |f| {
                f.setk(d, 4096);
                Ok(())
            })?;
            let jm = f.c(J_MAX);
            let room = f.sub(jm, len);
            let dv = f.get(d);
            let big = f.gt(dv, room);
            f.if_(big, |f| {
                f.set(d, room);
                Ok(())
            })?;
            let dv = f.get(d);
            f.rgrow(JOUT, dv);
            Ok(())
        })?;
        f.st64k(ST, W_BUMP, need);
        Ok(off)
    })?;

    m.define(rt.ob, |f| {
        let b = arg(f, 0);
        let pos = f.ld64k(ST, W_OUT);
        let cap = f.rlen(OUT);
        let full = f.ge(pos, cap);
        f.if_(full, |f| {
            let c = f.c(ERR_OUT_TOO_SMALL);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        f.st8(OUT, pos, b);
        let np = f.addk(pos, 1);
        f.st64k(ST, W_OUT, np);
        Ok(f.c(0))
    })?;

    m.define(rt.ocd, |f| {
        let off = arg(f, 0);
        let len = arg(f, 1);
        out_room_or_fail(f, rt, len)?;
        let z = f.c(0);
        f.for_range(z, len, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let b = f.cd8(p);
            f.call(rt.ob, &[b])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.os, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        let off = soff(f, s);
        let len = slen(f, s);
        out_room_or_fail(f, rt, len)?;
        let z = f.c(0);
        f.for_range(z, len, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let b = f.ld8(JOUT, p);
            f.call(rt.ob, &[b])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.osrc, |f| {
        let off = arg(f, 0);
        let len = arg(f, 1);
        out_room_or_fail(f, rt, len)?;
        let z = f.c(0);
        f.for_range(z, len, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let b = f.ld8(JSRC, p);
            f.call(rt.ob, &[b])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.oesc, |f| {
        let b = arg(f, 0);
        let is_q = f.eqk(b, i64::from(b'"'));
        let is_bs = f.eqk(b, i64::from(b'\\'));
        let esc = f.mor(is_q, is_bs);
        f.if_(esc, |f| {
            let bs = f.c(i64::from(b'\\'));
            f.call(rt.ob, &[bs])?;
            f.call(rt.ob, &[b])?;
            f.retk(0);
            Ok(())
        })?;
        let plain = f.gek(b, 0x20);
        f.if_(plain, |f| {
            f.call(rt.ob, &[b])?;
            f.retk(0);
            Ok(())
        })?;
        let bs = f.c(i64::from(b'\\'));
        f.call(rt.ob, &[bs])?;
        for (raw, e) in [(8, b'b'), (9, b't'), (10, b'n'), (12, b'f'), (13, b'r')] {
            let hit = f.eqk(b, raw);
            f.if_(hit, |f| {
                let c = f.c(i64::from(e));
                f.call(rt.ob, &[c])?;
                f.retk(0);
                Ok(())
            })?;
        }
        lit(f, rt, "u00")?;
        let hi = f.shrk(b, 4);
        let hc = f.addk(hi, i64::from(b'0'));
        f.call(rt.ob, &[hc])?;
        let lo = f.andk(b, 15);
        let is_digit = f.ltk(lo, 10);
        f.if_else(
            is_digit,
            |f| {
                let c = f.addk(lo, i64::from(b'0'));
                f.call(rt.ob, &[c])?;
                Ok(())
            },
            |f| {
                let c = f.addk(lo, i64::from(b'a') - 10);
                f.call(rt.ob, &[c])?;
                Ok(())
            },
        )?;
        Ok(f.c(0))
    })?;

    m.define(rt.ojs, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.if_(neg, |f| {
            lit(f, rt, "null")?;
            f.retk(0);
            Ok(())
        })?;
        let off = soff(f, s);
        let len = slen(f, s);
        // Escaping never shrinks a string: `len` + the two quotes is a lower bound.
        let quoted = f.addk(len, 2);
        out_room_or_fail(f, rt, quoted)?;
        let q = f.c(i64::from(b'"'));
        f.call(rt.ob, &[q])?;
        let z = f.c(0);
        f.for_range(z, len, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let b = f.ld8(JOUT, p);
            f.call(rt.oesc, &[b])?;
            Ok(())
        })?;
        let q = f.c(i64::from(b'"'));
        f.call(rt.ob, &[q])?;
        Ok(f.c(0))
    })?;

    m.define(rt.onode, |f| {
        let idx = arg(f, 0);
        let neg = f.ltk(idx, 0);
        f.if_(neg, |f| {
            lit(f, rt, "null")?;
            f.retk(0);
            Ok(())
        })?;
        let k = kind(f, rt, idx)?;
        let off = f.call(rt.j.off, &[idx])?;
        let len = f.call(rt.j.len, &[idx])?;
        let is_s = f.eqk(k, 5);
        f.if_else(
            is_s,
            |f| {
                let o = f.addk(off, -1);
                let l = f.addk(len, 2);
                f.call(rt.osrc, &[o, l])?;
                Ok(())
            },
            |f| {
                f.call(rt.osrc, &[off, len])?;
                Ok(())
            },
        )?;
        Ok(f.c(0))
    })?;

    m.define(rt.oi64, |f| {
        let v0 = arg(f, 0);
        let v = f.var(v0)?;
        let neg = f.ltk(v0, 0);
        f.if_(neg, |f| {
            let c = f.c(i64::from(b'-'));
            f.call(rt.ob, &[c])?;
            let z = f.c(0);
            let p = f.sub(z, v0);
            f.set(v, p);
            Ok(())
        })?;
        let n = f.vark(0)?;
        f.loop_(32, |f, lp| {
            let cur = f.get(v);
            let d = f.remk(cur, 10);
            let nv = f.get(n);
            let w = f.addk(nv, W_DIG);
            f.st64(ST, w, d);
            f.inc(n, 1);
            let q = f.divk(cur, 10);
            f.set(v, q);
            let done = f.lek(q, 0);
            f.break_if(lp, done)
        })?;
        let z = f.c(0);
        let nv = f.get(n);
        f.for_range(z, nv, |f, i, _| {
            let iv = f.get(i);
            let nn = f.get(n);
            let r = f.sub(nn, iv);
            let w = f.addk(r, W_DIG - 1);
            let d = f.ld64(ST, w);
            let c = f.addk(d, i64::from(b'0'));
            f.call(rt.ob, &[c])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.obool, |f| {
        let v = arg(f, 0);
        let t = f.truthy(v);
        f.if_else(t, |f| lit(f, rt, "true"), |f| lit(f, rt, "false"))?;
        Ok(f.c(0))
    })?;

    m.define(rt.key, |f| {
        let obj = arg(f, 0);
        let coff = arg(f, 1);
        let clen = arg(f, 2);
        let keep = arg(f, 3);
        let neg = f.ltk(obj, 0);
        f.ret_if(neg, -1)?;
        let k = kind(f, rt, obj)?;
        let not_obj = f.nek(k, 7);
        f.ret_if(not_obj, -1)?;
        let z = f.c(0);
        f.for_range(z, clen, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(coff, iv);
            let b = f.cd8(p);
            f.st8(JOUT, iv, b);
            Ok(())
        })?;
        let z = f.c(0);
        let r = f.call(rt.j.find_key, &[obj, z, clen])?;
        let miss = f.ltk(r, 0);
        f.ret_if(miss, -1)?;
        let rk = kind(f, rt, r)?;
        let is_null = f.eqk(rk, 1);
        let keepm = f.truthy(keep);
        let nk = f.not(keepm);
        let gone = f.mand(is_null, nk);
        f.ret_if(gone, -1)?;
        Ok(r)
    })?;

    m.define(rt.str_of, |f| {
        let idx = arg(f, 0);
        let neg = f.ltk(idx, 0);
        f.ret_if(neg, -1)?;
        let k = kind(f, rt, idx)?;
        let not_s = f.nek(k, 5);
        f.ret_if(not_s, -1)?;
        let n = f.call(rt.j.len, &[idx])?;
        let off = f.call(rt.bump, &[n])?;
        let r = f.call(rt.j.unescape, &[idx, off])?;
        let bad = f.ltk(r, 0);
        f.if_(bad, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(-1);
            Ok(())
        })?;
        // Give back the bytes the escapes did not need.
        let end = f.add(off, r);
        f.st64k(ST, W_BUMP, end);
        Ok(spack(f, off, r))
    })?;

    m.define(rt.load_bytes, |f| {
        let n = arg(f, 0);
        f.call(rt.j.init, &[])?;
        let r = f.call(rt.j.parse, &[n])?;
        let bad = f.ltk(r, 1);
        f.ret_if(bad, 0)?;
        Ok(f.c(1))
    })?;

    m.define(rt.load_in, |f| {
        let n = f.rlen(crate::gen::IN);
        let empty = f.eqk(n, 0);
        f.ret_if(empty, 0)?;
        let big = f.gtk(n, MAX_SRC_PARSE);
        f.ret_if(big, 0)?;
        f.rnew(JSRC, Elem::U8, n);
        let z = f.c(0);
        f.for_range(z, n, |f, i, _| {
            let iv = f.get(i);
            let b = f.ld8(crate::gen::IN, iv);
            f.st8(JSRC, iv, b);
            Ok(())
        })?;
        f.call(rt.load_bytes, &[n])
    })?;

    m.define(rt.load_s, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        let off = soff(f, s);
        let n = slen(f, s);
        let empty = f.eqk(n, 0);
        f.ret_if(empty, 0)?;
        let big = f.gtk(n, MAX_SRC_PARSE);
        f.ret_if(big, 0)?;
        f.rnew(JSRC, Elem::U8, n);
        let z = f.c(0);
        f.for_range(z, n, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let b = f.ld8(JOUT, p);
            f.st8(JSRC, iv, b);
            Ok(())
        })?;
        f.call(rt.load_bytes, &[n])
    })?;
    let _ = ST_WORDS;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// More gen-time helpers.
// ---------------------------------------------------------------------------------------------

/// Opens a string built with `sb_*` (nothing else may allocate until [`sb_close`]).
///
/// # Errors
/// Builder errors.
pub fn sb_open(f: &mut Fb<'_>) -> R<crate::ir::Var> {
    let b = f.ld64k(ST, W_BUMP);
    f.var(b)
}

/// Closes a string opened with [`sb_open`].
pub fn sb_close(f: &mut Fb<'_>, start: crate::ir::Var) -> V {
    let s = f.get(start);
    let e = f.ld64k(ST, W_BUMP);
    let l = f.sub(e, s);
    spack(f, s, l)
}

/// Appends a literal to the open string.
///
/// # Errors
/// Builder errors.
pub fn sb_lit(f: &mut Fb<'_>, rt: &Rt, l: &str) -> R<()> {
    let (a, b) = kc(f, l);
    f.call(rt.sb_cd, &[a, b])?;
    Ok(())
}

/// Appends a string to the open string.
///
/// # Errors
/// Builder errors.
pub fn sb_s(f: &mut Fb<'_>, rt: &Rt, s: V) -> R<()> {
    f.call(rt.sb_s, &[s])?;
    Ok(())
}

/// View of `s[k..]` (`s >= 0`, `k <= len`).
pub fn sub(f: &mut Fb<'_>, s: V, k: V) -> V {
    let off = soff(f, s);
    let len = slen(f, s);
    let o = f.add(off, k);
    let l = f.sub(len, k);
    spack(f, o, l)
}

/// Mask: byte is one of `set`.
pub fn byte_in(f: &mut Fb<'_>, b: V, set: &[u8]) -> M {
    let mut acc: Option<M> = None;
    for &c in set {
        let m = f.eqk(b, i64::from(c));
        acc = Some(match acc {
            Some(a) => f.mor(a, m),
            None => m,
        });
    }
    acc.unwrap_or_else(|| {
        let z = f.c(0);
        f.truthy(z)
    })
}

/// Mask: ASCII digit.
pub fn is_digit(f: &mut Fb<'_>, b: V) -> M {
    f.in_range(b, i64::from(b'0'), i64::from(b'9'))
}

/// ASCII lowercase of one byte.
///
/// # Errors
/// Builder errors.
pub fn lc(f: &mut Fb<'_>, b: V) -> R<V> {
    let v = f.var(b)?;
    let up = f.in_range(b, i64::from(b'A'), i64::from(b'Z'));
    f.if_(up, |f| {
        let x = f.addk(b, 32);
        f.set(v, x);
        Ok(())
    })?;
    Ok(f.get(v))
}

/// Mask → 0/1 value.
///
/// # Errors
/// Builder errors.
pub fn mval(f: &mut Fb<'_>, m: M) -> R<V> {
    let v = f.vark(0)?;
    f.if_(m, |f| {
        f.setk(v, 1);
        Ok(())
    })?;
    Ok(f.get(v))
}

/// `for i in 0..len(s)` over the bytes of `s >= 0`; the body gets `(i, byte, loop)`.
///
/// # Errors
/// Builder / body errors.
pub fn each_byte(f: &mut Fb<'_>, s: V, body: impl FnOnce(&mut Fb<'_>, V, V, Lp) -> R<()>) -> R<()> {
    let off = soff(f, s);
    let len = slen(f, s);
    let z = f.c(0);
    f.for_range(z, len, |f, i, lp| {
        let iv = f.get(i);
        let p = f.add(off, iv);
        let b = f.ld8(JOUT, p);
        body(f, iv, b, lp)
    })
}

/// Byte `k` of string `s` (caller checks bounds).
pub fn at(f: &mut Fb<'_>, s: V, k: V) -> V {
    let off = soff(f, s);
    let p = f.add(off, k);
    f.ld8(JOUT, p)
}

// ---------------------------------------------------------------------------------------------
// Strings.
// ---------------------------------------------------------------------------------------------

fn define_strings(m: &mut Module, rt: &Rt) -> R<()> {
    m.define(rt.ws_at, |f| {
        let pos = arg(f, 0);
        let end = arg(f, 1);
        let out = f.ge(pos, end);
        f.ret_if(out, 0)?;
        let b0 = f.ld8(JOUT, pos);
        let a = f.in_range(b0, 9, 13);
        let sp = f.eqk(b0, 32);
        let ascii = f.mor(a, sp);
        f.ret_if(ascii, 1)?;
        let rem = f.sub(end, pos);
        let two = f.gek(rem, 2);
        let c2 = f.eqk(b0, 0xC2);
        let c2 = f.mand(c2, two);
        f.if_(c2, |f| {
            let p1 = f.addk(pos, 1);
            let b1 = f.ld8(JOUT, p1);
            let hit = byte_in(f, b1, &[0x85, 0xA0]);
            f.ret_if(hit, 2)
        })?;
        let three = f.gek(rem, 3);
        let lead3 = byte_in(f, b0, &[0xE1, 0xE2, 0xE3]);
        let go = f.mand(lead3, three);
        f.if_(go, |f| {
            let p1 = f.addk(pos, 1);
            let b1 = f.ld8(JOUT, p1);
            let p2 = f.addk(pos, 2);
            let b2 = f.ld8(JOUT, p2);
            // U+1680
            let e1 = f.eqk(b0, 0xE1);
            let x = f.eqk(b1, 0x9A);
            let y = f.eqk(b2, 0x80);
            let h = f.mand(e1, x);
            let h = f.mand(h, y);
            f.ret_if(h, 3)?;
            // U+2000..U+200A, U+2028, U+2029, U+202F
            let e2 = f.eqk(b0, 0xE2);
            let x = f.eqk(b1, 0x80);
            let r = f.in_range(b2, 0x80, 0x8A);
            let s = byte_in(f, b2, &[0xA8, 0xA9, 0xAF]);
            let rs = f.mor(r, s);
            let h = f.mand(e2, x);
            let h = f.mand(h, rs);
            f.ret_if(h, 3)?;
            // U+205F
            let x = f.eqk(b1, 0x81);
            let y = f.eqk(b2, 0x9F);
            let h = f.mand(e2, x);
            let h = f.mand(h, y);
            f.ret_if(h, 3)?;
            // U+3000
            let e3 = f.eqk(b0, 0xE3);
            let x = f.eqk(b1, 0x80);
            let y = f.eqk(b2, 0x80);
            let h = f.mand(e3, x);
            let h = f.mand(h, y);
            f.ret_if(h, 3)
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.ws_before, |f| {
        let start = arg(f, 0);
        let pos = arg(f, 1);
        for n in 1..=3i64 {
            let p = f.addk(pos, -n);
            let ok = f.ge(p, start);
            f.if_(ok, |f| {
                let r = f.call(rt.ws_at, &[p, pos])?;
                let hit = f.eqk(r, n);
                f.ret_if(hit, n)
            })?;
        }
        Ok(f.c(0))
    })?;

    m.define(rt.trim, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let off = soff(f, s);
        let len = slen(f, s);
        let st = f.var(off)?;
        let e0 = f.add(off, len);
        let en = f.var(e0)?;
        // Each pass consumes >= 1 byte of `st..en`, so both loops stop within `len` passes.
        f.loop_(LOOP_MAX, |f, lp| {
            let a = f.get(st);
            let b = f.get(en);
            let n = f.call(rt.ws_at, &[a, b])?;
            let z = f.eqk(n, 0);
            f.break_if(lp, z)?;
            let a2 = f.add(a, n);
            f.set(st, a2);
            Ok(())
        })?;
        f.loop_(LOOP_MAX, |f, lp| {
            let a = f.get(st);
            let b = f.get(en);
            let n = f.call(rt.ws_before, &[a, b])?;
            let z = f.eqk(n, 0);
            f.break_if(lp, z)?;
            let b2 = f.sub(b, n);
            f.set(en, b2);
            Ok(())
        })?;
        let a = f.get(st);
        let b = f.get(en);
        let l = f.sub(b, a);
        Ok(spack(f, a, l))
    })?;

    m.define(rt.mem_cd, |f| {
        let off = arg(f, 0);
        let coff = arg(f, 1);
        let clen = arg(f, 2);
        let z = f.c(0);
        f.for_range(z, clen, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(off, iv);
            let a = f.ld8(JOUT, p);
            let q = f.add(coff, iv);
            let b = f.cd8(q);
            let ne = f.ne(a, b);
            f.ret_if(ne, 0)
        })?;
        Ok(f.c(1))
    })?;

    let cmp_cd = |m: &mut Module, fid: Fid, mode: u8| -> R<()> {
        m.define(fid, |f| {
            let s = arg(f, 0);
            let coff = arg(f, 1);
            let clen = arg(f, 2);
            let neg = f.ltk(s, 0);
            f.ret_if(neg, 0)?;
            let off = soff(f, s);
            let len = slen(f, s);
            match mode {
                0 => {
                    let ne = f.ne(len, clen);
                    f.ret_if(ne, 0)?;
                    f.call(rt.mem_cd, &[off, coff, clen])
                }
                1 => {
                    let short = f.lt(len, clen);
                    f.ret_if(short, 0)?;
                    f.call(rt.mem_cd, &[off, coff, clen])
                }
                2 => {
                    let short = f.lt(len, clen);
                    f.ret_if(short, 0)?;
                    let d = f.sub(len, clen);
                    let o = f.add(off, d);
                    f.call(rt.mem_cd, &[o, coff, clen])
                }
                _ => {
                    let short = f.lt(len, clen);
                    f.ret_if(short, 0)?;
                    let d = f.sub(len, clen);
                    let n = f.addk(d, 1);
                    let z = f.c(0);
                    f.for_range(z, n, |f, i, _| {
                        let iv = f.get(i);
                        let o = f.add(off, iv);
                        let r = f.call(rt.mem_cd, &[o, coff, clen])?;
                        let hit = f.truthy(r);
                        f.ret_if(hit, 1)
                    })?;
                    Ok(f.c(0))
                }
            }
        })
    };
    cmp_cd(m, rt.eq_cd, 0)?;
    cmp_cd(m, rt.starts_cd, 1)?;
    cmp_cd(m, rt.ends_cd, 2)?;
    cmp_cd(m, rt.has_cd, 3)?;

    let cmp_s = |m: &mut Module, fid: Fid, ci: bool| -> R<()> {
        m.define(fid, |f| {
            let a = arg(f, 0);
            let b = arg(f, 1);
            let an = f.ltk(a, 0);
            let bn = f.ltk(b, 0);
            let both_none = f.mand(an, bn);
            f.ret_if(both_none, 1)?;
            let one = f.mor(an, bn);
            f.ret_if(one, 0)?;
            let la = slen(f, a);
            let lb = slen(f, b);
            let ne = f.ne(la, lb);
            f.ret_if(ne, 0)?;
            let oa = soff(f, a);
            let ob = soff(f, b);
            let z = f.c(0);
            f.for_range(z, la, |f, i, _| {
                let iv = f.get(i);
                let pa = f.add(oa, iv);
                let pb = f.add(ob, iv);
                let x = f.ld8(JOUT, pa);
                let y = f.ld8(JOUT, pb);
                let (x, y) = if ci { (lc(f, x)?, lc(f, y)?) } else { (x, y) };
                let ne = f.ne(x, y);
                f.ret_if(ne, 0)
            })?;
            Ok(f.c(1))
        })
    };
    cmp_s(m, rt.eq, false)?;
    cmp_s(m, rt.eq_ci, true)?;

    m.define(rt.starts_s, |f| {
        let a = arg(f, 0);
        let b = arg(f, 1);
        let an = f.ltk(a, 0);
        let bn = f.ltk(b, 0);
        let any = f.mor(an, bn);
        f.ret_if(any, 0)?;
        let la = slen(f, a);
        let lb = slen(f, b);
        let short = f.lt(la, lb);
        f.ret_if(short, 0)?;
        let oa = soff(f, a);
        let pre = spack(f, oa, lb);
        f.call(rt.eq, &[pre, b])
    })?;

    m.define(rt.ends_s, |f| {
        let a = arg(f, 0);
        let b = arg(f, 1);
        let an = f.ltk(a, 0);
        let bn = f.ltk(b, 0);
        let any = f.mor(an, bn);
        f.ret_if(any, 0)?;
        let la = slen(f, a);
        let lb = slen(f, b);
        let short = f.lt(la, lb);
        f.ret_if(short, 0)?;
        let d = f.sub(la, lb);
        let tail = sub(f, a, d);
        f.call(rt.eq, &[tail, b])
    })?;

    m.define(rt.upto, |f| {
        let s = arg(f, 0);
        let c = arg(f, 1);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let off = soff(f, s);
        each_byte(f, s, |f, i, b, _| {
            let hit = f.eq(b, c);
            f.if_(hit, |f| {
                let r = spack(f, off, i);
                f.ret(r);
                Ok(())
            })
        })?;
        Ok(s)
    })?;

    m.define(rt.all_digits, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        each_byte(f, s, |f, _, b, _| {
            let d = is_digit(f, b);
            let nd = f.not(d);
            f.ret_if(nd, 0)
        })?;
        Ok(f.c(1))
    })?;

    m.define(rt.s_cd, |f| {
        let coff = arg(f, 0);
        let clen = arg(f, 1);
        let o = f.call(rt.bump, &[clen])?;
        let z = f.c(0);
        f.for_range(z, clen, |f, i, _| {
            let iv = f.get(i);
            let q = f.add(coff, iv);
            let b = f.cd8(q);
            let p = f.add(o, iv);
            f.st8(JOUT, p, b);
            Ok(())
        })?;
        Ok(spack(f, o, clen))
    })?;

    m.define(rt.src_s, |f| {
        let off = arg(f, 0);
        let len = arg(f, 1);
        let o = f.call(rt.bump, &[len])?;
        let z = f.c(0);
        f.for_range(z, len, |f, i, _| {
            let iv = f.get(i);
            let q = f.add(off, iv);
            let b = f.ld8(JSRC, q);
            let p = f.add(o, iv);
            f.st8(JOUT, p, b);
            Ok(())
        })?;
        Ok(spack(f, o, len))
    })?;

    m.define(rt.sb_b, |f| {
        let b = arg(f, 0);
        let one = f.c(1);
        let o = f.call(rt.bump, &[one])?;
        f.st8(JOUT, o, b);
        Ok(f.c(0))
    })?;

    m.define(rt.sb_s, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        each_byte(f, s, |f, _, b, _| {
            f.call(rt.sb_b, &[b])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.sb_cd, |f| {
        let coff = arg(f, 0);
        let clen = arg(f, 1);
        let z = f.c(0);
        f.for_range(z, clen, |f, i, _| {
            let iv = f.get(i);
            let q = f.add(coff, iv);
            let b = f.cd8(q);
            f.call(rt.sb_b, &[b])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    m.define(rt.cat, |f| {
        let a = arg(f, 0);
        let b = arg(f, 1);
        let st = sb_open(f)?;
        sb_s(f, rt, a)?;
        sb_s(f, rt, b)?;
        Ok(sb_close(f, st))
    })?;

    m.define(rt.digits, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let st = sb_open(f)?;
        each_byte(f, s, |f, _, b, _| {
            let d = is_digit(f, b);
            f.if_(d, |f| {
                f.call(rt.sb_b, &[b])?;
                Ok(())
            })
        })?;
        Ok(sb_close(f, st))
    })?;

    m.define(rt.lower, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let st = sb_open(f)?;
        each_byte(f, s, |f, _, b, _| {
            let l = lc(f, b)?;
            f.call(rt.sb_b, &[l])?;
            Ok(())
        })?;
        Ok(sb_close(f, st))
    })?;

    m.define(rt.sb_num, |f| {
        let v0 = arg(f, 0);
        let w = arg(f, 1);
        let v = f.var(v0)?;
        let n = f.vark(0)?;
        f.loop_(32, |f, lp| {
            let cur = f.get(v);
            let d = f.remk(cur, 10);
            let nv = f.get(n);
            let at = f.addk(nv, W_DIG);
            f.st64(ST, at, d);
            f.inc(n, 1);
            let q = f.divk(cur, 10);
            f.set(v, q);
            let done = f.lek(q, 0);
            f.break_if(lp, done)
        })?;
        let nv = f.get(n);
        f.for_range(nv, w, |f, _, _| {
            let c = f.c(i64::from(b'0'));
            f.call(rt.sb_b, &[c])?;
            Ok(())
        })?;
        let z = f.c(0);
        let nv = f.get(n);
        f.for_range(z, nv, |f, i, _| {
            let iv = f.get(i);
            let nn = f.get(n);
            let r = f.sub(nn, iv);
            let at = f.addk(r, W_DIG - 1);
            let d = f.ld64(ST, at);
            let c = f.addk(d, i64::from(b'0'));
            f.call(rt.sb_b, &[c])?;
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    let num_or_str = |m: &mut Module, fid: Fid, trim: bool| -> R<()> {
        m.define(fid, |f| {
            let idx = arg(f, 0);
            let neg = f.ltk(idx, 0);
            f.ret_if(neg, -1)?;
            let k = kind(f, rt, idx)?;
            let is_s = f.eqk(k, 5);
            f.if_(is_s, |f| {
                let s = str_of(f, rt, idx)?;
                let r = if trim { f.call(rt.trim, &[s])? } else { s };
                f.ret(r);
                Ok(())
            })?;
            let is_n = f.eqk(k, 4);
            f.if_(is_n, |f| {
                let o = f.call(rt.j.off, &[idx])?;
                let l = f.call(rt.j.len, &[idx])?;
                let r = f.call(rt.src_s, &[o, l])?;
                f.ret(r);
                Ok(())
            })?;
            Ok(f.c(-1))
        })
    };
    num_or_str(m, rt.scalar_str, true)?;
    num_or_str(m, rt.val_str, false)?;

    m.define(rt.parse_i64, |f| {
        let s = arg(f, 0);
        let z = f.c(0);
        f.st64k(ST, W_OK, z);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        let len = slen(f, s);
        let empty = f.eqk(len, 0);
        f.ret_if(empty, 0)?;
        let z = f.c(0);
        let b0 = at(f, s, z);
        let minus = f.eqk(b0, i64::from(b'-'));
        let plus = f.eqk(b0, i64::from(b'+'));
        let sign = f.mor(minus, plus);
        let start = mval(f, sign)?;
        let nd = f.sub(len, start);
        let none = f.lek(nd, 0);
        f.ret_if(none, 0)?;
        let isneg = mval(f, minus)?;
        let acc = f.vark(0)?;
        f.for_range(start, len, |f, i, _| {
            let iv = f.get(i);
            let b = at(f, s, iv);
            let dm = is_digit(f, b);
            let bad = f.not(dm);
            f.ret_if(bad, 0)?;
            let d = f.addk(b, -i64::from(b'0'));
            let a = f.get(acc);
            let n = f.truthy(isneg);
            f.if_else(
                n,
                |f| {
                    let mn = f.c(i64::MIN);
                    let lim0 = f.add(mn, d);
                    let lim = f.divk(lim0, 10);
                    let over = f.lt(a, lim);
                    f.ret_if(over, 0)?;
                    let t = f.mulk(a, 10);
                    let t = f.sub(t, d);
                    f.set(acc, t);
                    Ok(())
                },
                |f| {
                    let mx = f.c(i64::MAX);
                    let lim0 = f.sub(mx, d);
                    let lim = f.divk(lim0, 10);
                    let over = f.gt(a, lim);
                    f.ret_if(over, 0)?;
                    let t = f.mulk(a, 10);
                    let t = f.add(t, d);
                    f.set(acc, t);
                    Ok(())
                },
            )
        })?;
        let one = f.c(1);
        f.st64k(ST, W_OK, one);
        Ok(f.get(acc))
    })?;

    m.define(rt.val_u64, |f| {
        let idx = arg(f, 0);
        let allow = arg(f, 1);
        let neg = f.ltk(idx, 0);
        f.ret_if(neg, -1)?;
        let k = kind(f, rt, idx)?;
        let t = f.vark(-1)?;
        let is_n = f.eqk(k, 4);
        f.if_(is_n, |f| {
            let o = f.call(rt.j.off, &[idx])?;
            let l = f.call(rt.j.len, &[idx])?;
            let r = f.call(rt.src_s, &[o, l])?;
            f.set(t, r);
            Ok(())
        })?;
        let is_s = f.eqk(k, 5);
        let al = f.truthy(allow);
        let go = f.mand(is_s, al);
        f.if_(go, |f| {
            let s = str_of(f, rt, idx)?;
            let r = f.call(rt.trim, &[s])?;
            f.set(t, r);
            Ok(())
        })?;
        let tv = f.get(t);
        let none = f.ltk(tv, 0);
        f.ret_if(none, -1)?;
        let len = slen(f, tv);
        let empty = f.eqk(len, 0);
        f.ret_if(empty, -1)?;
        let z = f.c(0);
        let b0 = at(f, tv, z);
        let minus = f.eqk(b0, i64::from(b'-'));
        f.ret_if(minus, -1)?;
        let v = f.call(rt.parse_i64, &[tv])?;
        let ok = f.ld64k(ST, W_OK);
        let bad = f.eqk(ok, 0);
        f.ret_if(bad, -1)?;
        Ok(v)
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Time.
// ---------------------------------------------------------------------------------------------

const DAY_MS: i64 = 86_400_000;

fn define_time(m: &mut Module, rt: &Rt) -> R<()> {
    m.define(rt.dig, |f| {
        let pos = arg(f, 0);
        let n = arg(f, 1);
        let v = f.vark(0)?;
        let z = f.c(0);
        f.for_range(z, n, |f, i, _| {
            let iv = f.get(i);
            let p = f.add(pos, iv);
            let b = f.ld8(JOUT, p);
            let d = is_digit(f, b);
            let bad = f.not(d);
            f.ret_if(bad, -1)?;
            let cur = f.get(v);
            let t = f.mulk(cur, 10);
            let t = f.add(t, b);
            let t = f.addk(t, -i64::from(b'0'));
            f.set(v, t);
            Ok(())
        })?;
        Ok(f.get(v))
    })?;

    // Howard Hinnant's days_from_civil.
    m.define(rt.days_from, |f| {
        let y0 = arg(f, 0);
        let mo = arg(f, 1);
        let d = arg(f, 2);
        let y = f.var(y0)?;
        let early = f.lek(mo, 2);
        f.if_(early, |f| {
            let t = f.addk(y0, -1);
            f.set(y, t);
            Ok(())
        })?;
        let yv = f.get(y);
        let era = f.var(yv)?;
        let yneg = f.ltk(yv, 0);
        f.if_(yneg, |f| {
            let t = f.addk(yv, -399);
            f.set(era, t);
            Ok(())
        })?;
        let ev = f.get(era);
        let era = f.divk(ev, 400);
        let e400 = f.mulk(era, 400);
        let yoe = f.sub(yv, e400);
        let mm = f.var(mo)?;
        let late = f.gtk(mo, 2);
        f.if_else(
            late,
            |f| {
                let t = f.addk(mo, -3);
                f.set(mm, t);
                Ok(())
            },
            |f| {
                let t = f.addk(mo, 9);
                f.set(mm, t);
                Ok(())
            },
        )?;
        let mv = f.get(mm);
        let t = f.mulk(mv, 153);
        let t = f.addk(t, 2);
        let t = f.divk(t, 5);
        let t = f.add(t, d);
        let doy = f.addk(t, -1);
        let a = f.mulk(yoe, 365);
        let b = f.divk(yoe, 4);
        let c = f.divk(yoe, 100);
        let doe = f.add(a, b);
        let doe = f.sub(doe, c);
        let doe = f.add(doe, doy);
        let e = f.mulk(era, 146_097);
        let r = f.add(e, doe);
        Ok(f.addk(r, -719_468))
    })?;

    m.define(rt.ts_iso, |f| {
        let ms = arg(f, 0);
        // Floor division by a day.
        let days = f.var(ms)?;
        let q = f.divk(ms, DAY_MS);
        f.set(days, q);
        let qd = f.mulk(q, DAY_MS);
        let r0 = f.sub(ms, qd);
        let rem = f.var(r0)?;
        let neg = f.ltk(r0, 0);
        f.if_(neg, |f| {
            let q2 = f.addk(q, -1);
            f.set(days, q2);
            let r2 = f.addk(r0, DAY_MS);
            f.set(rem, r2);
            Ok(())
        })?;
        // civil_from_days.
        let dv = f.get(days);
        let z = f.addk(dv, 719_468);
        let zz = f.var(z)?;
        let zneg = f.ltk(z, 0);
        f.if_(zneg, |f| {
            let t = f.addk(z, -146_096);
            f.set(zz, t);
            Ok(())
        })?;
        let zv = f.get(zz);
        let era = f.divk(zv, 146_097);
        let e = f.mulk(era, 146_097);
        let doe = f.sub(z, e);
        let a = f.divk(doe, 1460);
        let b = f.divk(doe, 36_524);
        let c = f.divk(doe, 146_096);
        let t = f.sub(doe, a);
        let t = f.add(t, b);
        let t = f.sub(t, c);
        let yoe = f.divk(t, 365);
        let e4 = f.mulk(era, 400);
        let y = f.add(yoe, e4);
        let a = f.mulk(yoe, 365);
        let b = f.divk(yoe, 4);
        let c = f.divk(yoe, 100);
        let t = f.add(a, b);
        let t = f.sub(t, c);
        let doy = f.sub(doe, t);
        let t = f.mulk(doy, 5);
        let t = f.addk(t, 2);
        let mp = f.divk(t, 153);
        let t = f.mulk(mp, 153);
        let t = f.addk(t, 2);
        let t = f.divk(t, 5);
        let t = f.sub(doy, t);
        let day = f.addk(t, 1);
        let mo = f.var(mp)?;
        let lo = f.ltk(mp, 10);
        f.if_else(
            lo,
            |f| {
                let t = f.addk(mp, 3);
                f.set(mo, t);
                Ok(())
            },
            |f| {
                let t = f.addk(mp, -9);
                f.set(mo, t);
                Ok(())
            },
        )?;
        let mv = f.get(mo);
        let yy = f.var(y)?;
        let early = f.lek(mv, 2);
        f.if_(early, |f| {
            let t = f.addk(y, 1);
            f.set(yy, t);
            Ok(())
        })?;
        let yv = f.get(yy);
        let ok = f.in_range(yv, 0, 9999);
        let bad = f.not(ok);
        f.ret_if(bad, -1)?;
        let rv = f.get(rem);
        let hh = f.divk(rv, 3_600_000);
        let t = f.remk(rv, 3_600_000);
        let mi = f.divk(t, 60_000);
        let t = f.remk(t, 60_000);
        let ss = f.divk(t, 1000);
        let ml = f.remk(t, 1000);
        let st = sb_open(f)?;
        let parts: [(V, i64, Option<u8>); 7] = [
            (yv, 4, Some(b'-')),
            (mv, 2, Some(b'-')),
            (day, 2, Some(b'T')),
            (hh, 2, Some(b':')),
            (mi, 2, Some(b':')),
            (ss, 2, Some(b'.')),
            (ml, 3, Some(b'Z')),
        ];
        for (v, w, sep) in parts {
            let wv = f.c(w);
            f.call(rt.sb_num, &[v, wv])?;
            if let Some(c) = sep {
                let cv = f.c(i64::from(c));
                f.call(rt.sb_b, &[cv])?;
            }
        }
        Ok(sb_close(f, st))
    })?;

    m.define(rt.now_iso, |f| {
        let n = f.ld64k(ST, W_NOW);
        let s = f.call(rt.ts_iso, &[n])?;
        let bad = f.ltk(s, 0);
        f.if_(bad, |f| {
            let z = f.c(0);
            let r = f.call(rt.ts_iso, &[z])?;
            f.ret(r);
            Ok(())
        })?;
        Ok(s)
    })?;

    m.define(rt.parse_ts, |f| {
        let s = arg(f, 0);
        let meta = arg(f, 1);
        let z = f.c(0);
        f.st64k(ST, W_OK, z);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        let off = soff(f, s);
        let len = slen(f, s);
        let short = f.ltk(len, 20);
        f.ret_if(short, 0)?;
        let end = f.add(off, len);
        let at_is = |f: &mut Fb<'_>, k: i64, set: &[u8]| -> M {
            let p = f.addk(off, k);
            let b = f.ld8(JOUT, p);
            byte_in(f, b, set)
        };
        let num = |f: &mut Fb<'_>, k: i64, n: i64| -> R<V> {
            let p = f.addk(off, k);
            let nv = f.c(n);
            f.call(rt.dig, &[p, nv])
        };
        let s1 = at_is(f, 4, b"-");
        let s2 = at_is(f, 7, b"-");
        let s3 = at_is(f, 10, b"Tt ");
        let s4 = at_is(f, 13, b":");
        let s5 = at_is(f, 16, b":");
        let a = f.mand(s1, s2);
        let a = f.mand(a, s3);
        let a = f.mand(a, s4);
        let a = f.mand(a, s5);
        let bad = f.not(a);
        f.ret_if(bad, 0)?;
        let is_t = at_is(f, 10, b"T");
        let is_t = mval(f, is_t)?;
        let y = num(f, 0, 4)?;
        let mo = num(f, 5, 2)?;
        let d = num(f, 8, 2)?;
        let h = num(f, 11, 2)?;
        let mi = num(f, 14, 2)?;
        let se = num(f, 17, 2)?;
        // Range checks (a -1 from `dig` fails them too).
        let ok = f.in_range(y, 0, 9999);
        let x = f.in_range(mo, 1, 12);
        let ok = f.mand(ok, x);
        let x = f.in_range(h, 0, 23);
        let ok = f.mand(ok, x);
        let x = f.in_range(mi, 0, 59);
        let ok = f.mand(ok, x);
        let x = f.in_range(se, 0, 59);
        let ok = f.mand(ok, x);
        let x = f.gek(d, 1);
        let ok = f.mand(ok, x);
        let bad = f.not(ok);
        f.ret_if(bad, 0)?;
        let dim = f.vark(31)?;
        let thirty = byte_in(f, mo, &[4, 6, 9, 11]);
        f.if_(thirty, |f| {
            f.setk(dim, 30);
            Ok(())
        })?;
        let feb = f.eqk(mo, 2);
        f.if_(feb, |f| {
            f.setk(dim, 28);
            let r4 = f.remk(y, 4);
            let r100 = f.remk(y, 100);
            let r400 = f.remk(y, 400);
            let a = f.eqk(r4, 0);
            let b = f.nek(r100, 0);
            let c = f.eqk(r400, 0);
            let bc = f.mor(b, c);
            let leap = f.mand(a, bc);
            f.if_(leap, |f| {
                f.setk(dim, 29);
                Ok(())
            })
        })?;
        let dv = f.get(dim);
        let over = f.gt(d, dv);
        f.ret_if(over, 0)?;

        let p0 = f.addk(off, 19);
        let p = f.var(p0)?;
        let ms = f.vark(0)?;
        let frac = f.vark(0)?;
        let more = f.lt(p0, end);
        f.if_(more, |f| {
            let b = f.ld8(JOUT, p0);
            let dot = f.eqk(b, i64::from(b'.'));
            f.if_(dot, |f| {
                f.setk(frac, 1);
                let st = f.addk(p0, 1);
                f.set(p, st);
                let cnt = f.vark(0)?;
                f.for_range(st, end, |f, i, lp| {
                    let iv = f.get(i);
                    let b = f.ld8(JOUT, iv);
                    let dm = is_digit(f, b);
                    let nd = f.not(dm);
                    f.break_if(lp, nd)?;
                    f.inc(cnt, 1);
                    let c = f.get(cnt);
                    let first3 = f.lek(c, 3);
                    f.if_(first3, |f| {
                        let cur = f.get(ms);
                        let t = f.mulk(cur, 10);
                        let t = f.add(t, b);
                        let t = f.addk(t, -i64::from(b'0'));
                        f.set(ms, t);
                        Ok(())
                    })
                })?;
                let c = f.get(cnt);
                let none = f.eqk(c, 0);
                f.ret_if(none, 0)?;
                for (k, mul) in [(1, 100), (2, 10)] {
                    let hit = f.eqk(c, k);
                    f.if_(hit, |f| {
                        let cur = f.get(ms);
                        let t = f.mulk(cur, mul);
                        f.set(ms, t);
                        Ok(())
                    })?;
                }
                let pv = f.get(p);
                let np = f.add(pv, c);
                f.set(p, np);
                Ok(())
            })
        })?;
        let pv = f.get(p);
        let more = f.lt(pv, end);
        let none = f.not(more);
        f.ret_if(none, 0)?;
        let c = f.ld8(JOUT, pv);
        let offm = f.vark(0)?;
        let zulu = byte_in(f, c, b"Zz");
        f.if_else(
            zulu,
            |f| {
                let np = f.addk(pv, 1);
                f.set(p, np);
                Ok(())
            },
            |f| {
                let sgn = byte_in(f, c, b"+-");
                let nsg = f.not(sgn);
                f.ret_if(nsg, 0)?;
                let q0 = f.addk(pv, 3);
                let short = f.gt(q0, end);
                f.ret_if(short, 0)?;
                let p1 = f.addk(pv, 1);
                let two = f.c(2);
                let oh = f.call(rt.dig, &[p1, two])?;
                let q = f.var(q0)?;
                let colon = f.vark(0)?;
                let room = f.lt(q0, end);
                f.if_(room, |f| {
                    let b = f.ld8(JOUT, q0);
                    let isc = f.eqk(b, i64::from(b':'));
                    f.if_(isc, |f| {
                        f.setk(colon, 1);
                        let t = f.addk(q0, 1);
                        f.set(q, t);
                        Ok(())
                    })
                })?;
                // `±HHMM` is only accepted by the Meta form: `T`, no fraction.
                let cv = f.get(colon);
                let nocolon = f.eqk(cv, 0);
                let mt = f.truthy(meta);
                let fr = f.get(frac);
                let nofr = f.eqk(fr, 0);
                let tt = f.truthy(is_t);
                let allowed = f.mand(mt, nofr);
                let allowed = f.mand(allowed, tt);
                let na = f.not(allowed);
                let bad = f.mand(nocolon, na);
                f.ret_if(bad, 0)?;
                let qv = f.get(q);
                let qe = f.addk(qv, 2);
                let short = f.gt(qe, end);
                f.ret_if(short, 0)?;
                let om = f.call(rt.dig, &[qv, two])?;
                let a = f.in_range(oh, 0, 23);
                let b = f.in_range(om, 0, 59);
                let ok = f.mand(a, b);
                let bad = f.not(ok);
                f.ret_if(bad, 0)?;
                let t = f.mulk(oh, 60);
                let t = f.add(t, om);
                let t = f.mulk(t, 60_000);
                let minus = f.eqk(c, i64::from(b'-'));
                f.if_else(
                    minus,
                    |f| {
                        let z = f.c(0);
                        let n = f.sub(z, t);
                        f.set(offm, n);
                        Ok(())
                    },
                    |f| {
                        f.set(offm, t);
                        Ok(())
                    },
                )?;
                f.set(p, qe);
                Ok(())
            },
        )?;
        let pv = f.get(p);
        let trailing = f.ne(pv, end);
        f.ret_if(trailing, 0)?;
        let days = f.call(rt.days_from, &[y, mo, d])?;
        let t = f.mulk(days, DAY_MS);
        let a = f.mulk(h, 3_600_000);
        let t = f.add(t, a);
        let a = f.mulk(mi, 60_000);
        let t = f.add(t, a);
        let a = f.mulk(se, 1000);
        let t = f.add(t, a);
        let msv = f.get(ms);
        let t = f.add(t, msv);
        let ov = f.get(offm);
        let t = f.sub(t, ov);
        let one = f.c(1);
        f.st64k(ST, W_OK, one);
        Ok(t)
    })?;

    // ts -> iso or now.
    let iso_or_now = |f: &mut Fb<'_>, ms: V| -> R<()> {
        let s = f.call(rt.ts_iso, &[ms])?;
        let ok = f.gek(s, 0);
        f.ret_v_if(ok, s)?;
        let n = f.call(rt.now_iso, &[])?;
        f.ret(n);
        Ok(())
    };

    m.define(rt.wa_ts, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        let l = slen(f, t);
        let empty = f.eqk(l, 0);
        let none = f.mor(neg, empty);
        f.if_(none, |f| {
            let n = f.call(rt.now_iso, &[])?;
            f.ret(n);
            Ok(())
        })?;
        let z = f.c(0);
        let ms = f.call(rt.parse_ts, &[t, z])?;
        let ok = f.ld64k(ST, W_OK);
        let okm = f.truthy(ok);
        f.if_(okm, |f| iso_or_now(f, ms))?;
        let n = f.call(rt.parse_i64, &[t])?;
        let ok = f.ld64k(ST, W_OK);
        let okm = f.truthy(ok);
        f.if_(okm, |f| {
            let big = f.gtk(n, 1_000_000_000_000);
            f.if_(big, |f| iso_or_now(f, n))?;
            let pos = f.gtk(n, 0);
            f.if_(pos, |f| {
                let ms = f.mulk(n, 1000);
                iso_or_now(f, ms)
            })
        })?;
        f.call(rt.now_iso, &[])
    })?;

    m.define(rt.fb_ts, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        let l = slen(f, t);
        let empty = f.eqk(l, 0);
        let none = f.mor(neg, empty);
        f.if_(none, |f| {
            let n = f.call(rt.now_iso, &[])?;
            f.ret(n);
            Ok(())
        })?;
        let one = f.c(1);
        let ms = f.call(rt.parse_ts, &[s, one])?;
        let ok = f.ld64k(ST, W_OK);
        let okm = f.truthy(ok);
        f.if_(okm, |f| iso_or_now(f, ms))?;
        f.call(rt.now_iso, &[])
    })?;

    m.define(rt.zalo_ts, |f| {
        let s = arg(f, 0);
        let n = f.call(rt.parse_i64, &[s])?;
        let ok = f.ld64k(ST, W_OK);
        let okm = f.truthy(ok);
        let pos = f.gtk(n, 0);
        let go = f.mand(okm, pos);
        f.if_(go, |f| iso_or_now(f, n))?;
        f.call(rt.now_iso, &[])
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Phone numbers, WhatsApp JIDs, Zalo UIDs, UTF-16 slices and lead matching.
// ---------------------------------------------------------------------------------------------

/// Mask: string `s` starts with the literal.
///
/// # Errors
/// Builder errors.
pub fn starts_lit(f: &mut Fb<'_>, rt: &Rt, s: V, l: &str) -> R<M> {
    let (a, b) = kc(f, l);
    let r = f.call(rt.starts_cd, &[s, a, b])?;
    Ok(f.truthy(r))
}

/// Mask: string `s` ends with the literal.
///
/// # Errors
/// Builder errors.
pub fn ends_lit(f: &mut Fb<'_>, rt: &Rt, s: V, l: &str) -> R<M> {
    let (a, b) = kc(f, l);
    let r = f.call(rt.ends_cd, &[s, a, b])?;
    Ok(f.truthy(r))
}

/// Mask: string `s` contains the literal.
///
/// # Errors
/// Builder errors.
pub fn has_lit(f: &mut Fb<'_>, rt: &Rt, s: V, l: &str) -> R<M> {
    let (a, b) = kc(f, l);
    let r = f.call(rt.has_cd, &[s, a, b])?;
    Ok(f.truthy(r))
}

fn define_phone(m: &mut Module, rt: &Rt) -> R<()> {
    m.define(rt.e164, |f| {
        let s = arg(f, 0);
        let country = arg(f, 1);
        let raw = f.call(rt.trim, &[s])?;
        let neg = f.ltk(raw, 0);
        f.ret_if(neg, -1)?;
        let rl = slen(f, raw);
        let empty = f.eqk(rl, 0);
        f.ret_if(empty, -1)?;
        let z = f.c(0);
        let b0 = at(f, raw, z);
        let plus = f.eqk(b0, i64::from(b'+'));
        let has_plus = mval(f, plus)?;
        let content = sub(f, raw, has_plus);
        each_byte(f, content, |f, _, b, _| {
            let d = is_digit(f, b);
            let p = byte_in(f, b, b" -()./");
            let ok = f.mor(d, p);
            let bad = f.not(ok);
            f.ret_if(bad, -1)
        })?;
        let dg = f.call(rt.digits, &[content])?;
        let dl = slen(f, dg);
        let none = f.eqk(dl, 0);
        f.ret_if(none, -1)?;
        let fin = f.var(dg)?;
        let done = f.vark(0)?;
        let hp = f.truthy(has_plus);
        f.if_(hp, |f| {
            f.setk(done, 1);
            Ok(())
        })?;
        let step = |f: &mut Fb<'_>, body: &dyn Fn(&mut Fb<'_>) -> R<()>| -> R<()> {
            let dv = f.get(done);
            let open = f.eqk(dv, 0);
            f.if_(open, |f| body(f))
        };
        step(f, &|f| {
            let p00 = starts_lit(f, rt, dg, "00")?;
            f.if_(p00, |f| {
                let two = f.c(2);
                let r = sub(f, dg, two);
                f.set(fin, r);
                f.setk(done, 1);
                Ok(())
            })
        })?;
        let has_c = f.gek(country, 0);
        f.if_else(
            has_c,
            |f| {
                // trim_start_matches('+').trim()
                let co = soff(f, country);
                let cl = slen(f, country);
                let k = f.vark(0)?;
                f.for_range(z, cl, |f, i, lp| {
                    let iv = f.get(i);
                    let p = f.add(co, iv);
                    let b = f.ld8(JOUT, p);
                    let np = f.nek(b, i64::from(b'+'));
                    f.break_if(lp, np)?;
                    f.inc(k, 1);
                    Ok(())
                })?;
                let kv = f.get(k);
                let c1 = sub(f, country, kv);
                let ctry = f.call(rt.trim, &[c1])?;
                step(f, &|f| {
                    let zero = s_lit(f, rt, "0")?;
                    let p0 = f.call(rt.cat, &[zero, ctry])?;
                    let hit = f.call(rt.starts_s, &[dg, p0])?;
                    let hit = f.truthy(hit);
                    f.if_(hit, |f| {
                        let pl = slen(f, p0);
                        let rest = sub(f, dg, pl);
                        let r = f.call(rt.cat, &[ctry, rest])?;
                        f.set(fin, r);
                        f.setk(done, 1);
                        Ok(())
                    })
                })?;
                step(f, &|f| {
                    let hit = starts_lit(f, rt, dg, "0")?;
                    f.if_(hit, |f| {
                        let one = f.c(1);
                        let rest = sub(f, dg, one);
                        let r = f.call(rt.cat, &[ctry, rest])?;
                        f.set(fin, r);
                        f.setk(done, 1);
                        Ok(())
                    })
                })?;
                step(f, &|f| {
                    let hit = f.call(rt.starts_s, &[dg, ctry])?;
                    let hit = f.truthy(hit);
                    f.if_(hit, |f| {
                        f.setk(done, 1);
                        Ok(())
                    })
                })?;
                step(f, &|f| {
                    let small = f.lek(dl, 10);
                    f.if_(small, |f| {
                        let r = f.call(rt.cat, &[ctry, dg])?;
                        f.set(fin, r);
                        f.setk(done, 1);
                        Ok(())
                    })
                })
            },
            |f| {
                step(f, &|f| {
                    let hit = starts_lit(f, rt, dg, "084")?;
                    f.if_(hit, |f| {
                        let three = f.c(3);
                        let rest = sub(f, dg, three);
                        let p = s_lit(f, rt, "84")?;
                        let r = f.call(rt.cat, &[p, rest])?;
                        f.set(fin, r);
                        f.setk(done, 1);
                        Ok(())
                    })
                })?;
                step(f, &|f| {
                    let hit = starts_lit(f, rt, dg, "0")?;
                    f.ret_if(hit, -1)
                })
            },
        )?;
        let fv = f.get(fin);
        let fl = slen(f, fv);
        let ok = f.in_range(fl, 7, 15);
        let bad = f.not(ok);
        f.ret_if(bad, -1)?;
        let ad = f.call(rt.all_digits, &[fv])?;
        let nd = f.eqk(ad, 0);
        f.ret_if(nd, -1)?;
        Ok(fv)
    })?;

    m.define(rt.phone_digits, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let off = soff(f, s);
        let cut = f.var(s)?;
        each_byte(f, s, |f, i, b, lp| {
            let d = is_digit(f, b);
            let p = byte_in(f, b, b" +-().,[]");
            let ok = f.mor(d, p);
            let stop = f.not(ok);
            f.if_(stop, |f| {
                let r = spack(f, off, i);
                f.set(cut, r);
                Ok(())
            })?;
            f.break_if(lp, stop)
        })?;
        let part = f.get(cut);
        let dg = f.call(rt.digits, &[part])?;
        let p = starts_lit(f, rt, dg, "0084")?;
        f.if_(p, |f| {
            let zero = s_lit(f, rt, "0")?;
            let four = f.c(4);
            let rest = sub(f, dg, four);
            let r = f.call(rt.cat, &[zero, rest])?;
            f.ret(r);
            Ok(())
        })?;
        let p = starts_lit(f, rt, dg, "84")?;
        f.if_(p, |f| {
            let zero = s_lit(f, rt, "0")?;
            let two = f.c(2);
            let rest = sub(f, dg, two);
            let r = f.call(rt.cat, &[zero, rest])?;
            f.ret(r);
            Ok(())
        })?;
        Ok(dg)
    })?;

    m.define(rt.is_vn_mobile, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, 0)?;
        let n = f.call(rt.phone_digits, &[s])?;
        let l = slen(f, n);
        let ne = f.nek(l, 10);
        f.ret_if(ne, 0)?;
        let z = f.c(0);
        let b0 = at(f, n, z);
        let one = f.c(1);
        let b1 = at(f, n, one);
        let a = f.eqk(b0, i64::from(b'0'));
        let b = byte_in(f, b1, b"35789");
        let ok = f.mand(a, b);
        mval(f, ok)
    })?;

    m.define(rt.zuid_valid, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        f.ret_if(neg, 0)?;
        let l = slen(f, t);
        let empty = f.eqk(l, 0);
        f.ret_if(empty, 0)?;
        let low = f.call(rt.lower, &[t])?;
        for bad in ["0", "-0", "-1", "null", "undefined"] {
            let hit = eq_lit(f, rt, low, bad)?;
            f.ret_if(hit, 0)?;
        }
        let zeros = f.vark(1)?;
        each_byte(f, t, |f, _, b, lp| {
            let nz = f.nek(b, i64::from(b'0'));
            f.if_(nz, |f| {
                f.setk(zeros, 0);
                Ok(())
            })?;
            f.break_if(lp, nz)
        })?;
        let zv = f.get(zeros);
        let all = f.truthy(zv);
        f.ret_if(all, 0)?;
        Ok(f.c(1))
    })?;

    m.define(rt.jid_to_phone, |f| {
        let s = arg(f, 0);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let a = ends_lit(f, rt, s, "@s.whatsapp.net")?;
        let b = ends_lit(f, rt, s, "@c.us")?;
        let direct = f.mor(a, b);
        let nd = f.not(direct);
        f.ret_if(nd, -1)?;
        let at_c = f.c(i64::from(b'@'));
        let u = f.call(rt.upto, &[s, at_c])?;
        let colon = f.c(i64::from(b':'));
        let u = f.call(rt.upto, &[u, colon])?;
        let d = f.call(rt.digits, &[u])?;
        let l = slen(f, d);
        let empty = f.eqk(l, 0);
        f.ret_if(empty, -1)?;
        Ok(d)
    })?;

    // Number of ASCII digits in `s` (gen-time helper body).
    let count_digits = |f: &mut Fb<'_>, s: V| -> R<V> {
        let n = f.vark(0)?;
        each_byte(f, s, |f, _, b, _| {
            let d = is_digit(f, b);
            f.if_(d, |f| {
                f.inc(n, 1);
                Ok(())
            })
        })?;
        Ok(f.get(n))
    };

    m.define(rt.is_lid, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        f.ret_if(neg, 0)?;
        let h = has_lit(f, rt, t, "@lid")?;
        f.ret_if(h, 1)?;
        let p = starts_lit(f, rt, t, "12036")?;
        let np = f.not(p);
        f.ret_if(np, 0)?;
        let n = count_digits(f, t)?;
        let ok = f.gek(n, 14);
        mval(f, ok)
    })?;

    m.define(rt.lid_user, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        f.ret_if(neg, -1)?;
        let h = has_lit(f, rt, t, "@lid")?;
        f.if_(h, |f| {
            let at_c = f.c(i64::from(b'@'));
            let u = f.call(rt.upto, &[t, at_c])?;
            let colon = f.c(i64::from(b':'));
            let u = f.call(rt.upto, &[u, colon])?;
            let l = slen(f, u);
            let some = f.gtk(l, 0);
            f.ret_v_if(some, u)
        })?;
        let p = starts_lit(f, rt, t, "12036")?;
        let np = f.not(p);
        f.ret_if(np, -1)?;
        let off = soff(f, t);
        let n = f.vark(0)?;
        each_byte(f, t, |f, _, b, lp| {
            let d = is_digit(f, b);
            let nd = f.not(d);
            f.break_if(lp, nd)?;
            f.inc(n, 1);
            Ok(())
        })?;
        let nv = f.get(n);
        let short = f.ltk(nv, 14);
        f.ret_if(short, -1)?;
        Ok(spack(f, off, nv))
    })?;

    m.define(rt.phone_to_jid, |f| {
        let s = arg(f, 0);
        let d = f.call(rt.digits, &[s])?;
        let st = sb_open(f)?;
        sb_s(f, rt, d)?;
        sb_lit(f, rt, "@s.whatsapp.net")?;
        Ok(sb_close(f, st))
    })?;

    m.define(rt.utf16_slice, |f| {
        let s = arg(f, 0);
        let start = arg(f, 1);
        let len = arg(f, 2);
        let neg = f.ltk(s, 0);
        f.ret_if(neg, -1)?;
        let off = soff(f, s);
        let blen = slen(f, s);
        let end_t = f.add(start, len);
        let sb = f.vark(-1)?;
        let eb = f.vark(-1)?;
        let z0 = f.eqk(start, 0);
        f.if_(z0, |f| {
            f.setk(sb, 0);
            Ok(())
        })?;
        let z1 = f.eqk(end_t, 0);
        f.if_(z1, |f| {
            f.setk(eb, 0);
            Ok(())
        })?;
        let units = f.vark(0)?;
        let p = f.vark(0)?;
        let mark = |f: &mut Fb<'_>, pos: V| -> R<()> {
            let u = f.get(units);
            let a = f.eq(u, start);
            let sv = f.get(sb);
            let b = f.ltk(sv, 0);
            let h = f.mand(a, b);
            f.if_(h, |f| {
                f.set(sb, pos);
                Ok(())
            })?;
            let a = f.eq(u, end_t);
            let ev = f.get(eb);
            let b = f.ltk(ev, 0);
            let h = f.mand(a, b);
            f.if_(h, |f| {
                f.set(eb, pos);
                Ok(())
            })
        };
        // `p` advances by 1..=4 bytes per pass, so the loop ends within `blen` passes.
        f.loop_(LOOP_MAX, |f, lp| {
            let pv = f.get(p);
            let done = f.ge(pv, blen);
            f.break_if(lp, done)?;
            mark(f, pv)?;
            let q = f.add(off, pv);
            let b = f.ld8(JOUT, q);
            let n = f.vark(1)?;
            let w = f.vark(1)?;
            let x = f.gek(b, 0xC0);
            f.if_(x, |f| {
                f.setk(n, 2);
                Ok(())
            })?;
            let x = f.gek(b, 0xE0);
            f.if_(x, |f| {
                f.setk(n, 3);
                Ok(())
            })?;
            let x = f.gek(b, 0xF0);
            f.if_(x, |f| {
                f.setk(n, 4);
                f.setk(w, 2);
                Ok(())
            })?;
            let wv = f.get(w);
            let u = f.get(units);
            let u2 = f.add(u, wv);
            f.set(units, u2);
            let nv = f.get(n);
            let p2 = f.add(pv, nv);
            f.set(p, p2);
            Ok(())
        })?;
        mark(f, blen)?;
        let a = f.get(sb);
        let b = f.get(eb);
        let an = f.ltk(a, 0);
        let bn = f.ltk(b, 0);
        let any = f.mor(an, bn);
        f.ret_if(any, -1)?;
        let inv = f.gt(a, b);
        f.ret_if(inv, -1)?;
        let o = f.add(off, a);
        let l = f.sub(b, a);
        Ok(spack(f, o, l))
    })?;

    m.define(rt.lookup_digits, |f| {
        let s = arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let neg = f.ltk(t, 0);
        f.ret_if(neg, -1)?;
        let l = slen(f, t);
        let empty = f.eqk(l, 0);
        f.ret_if(empty, -1)?;
        let c = s_lit(f, rt, "84")?;
        let e0 = f.call(rt.e164, &[t, c])?;
        let e = f.var(e0)?;
        let miss = f.ltk(e0, 0);
        f.if_(miss, |f| {
            let j = f.call(rt.jid_to_phone, &[t])?;
            f.set(e, j);
            Ok(())
        })?;
        let ev = f.get(e);
        let miss = f.ltk(ev, 0);
        f.ret_if(miss, -1)?;
        let d = f.call(rt.digits, &[ev])?;
        let l = slen(f, d);
        let empty = f.eqk(l, 0);
        f.ret_if(empty, -1)?;
        Ok(d)
    })?;

    m.define(rt.lead_match, |f| {
        let ld = arg(f, 0);
        let le = arg(f, 1);
        let tg = arg(f, 2);
        let r = f.call(rt.eq, &[ld, tg])?;
        let h = f.truthy(r);
        f.ret_if(h, 1)?;
        let has = f.gek(le, 0);
        f.if_(has, |f| {
            let r = f.call(rt.eq, &[le, tg])?;
            let h = f.truthy(r);
            f.ret_if(h, 1)
        })?;
        let p = starts_lit(f, rt, ld, "00")?;
        f.if_(p, |f| {
            let two = f.c(2);
            let rest = sub(f, ld, two);
            let r = f.call(rt.eq, &[rest, tg])?;
            let h = f.truthy(r);
            f.ret_if(h, 1)
        })?;
        // Rules 4 and 5: one side without its leading 0 is a 7+ digit suffix of the other,
        // the remaining head being a 1..=4 digit country code.
        for (a, b) in [(ld, tg), (tg, ld)] {
            let sv = f.var(a)?;
            let p0 = starts_lit(f, rt, a, "0")?;
            f.if_(p0, |f| {
                let one = f.c(1);
                let r = sub(f, a, one);
                f.set(sv, r);
                Ok(())
            })?;
            let s = f.get(sv);
            let sl = slen(f, s);
            let long = f.gek(sl, 7);
            let e = f.call(rt.ends_s, &[b, s])?;
            let e = f.truthy(e);
            let bl = slen(f, b);
            let cc = f.sub(bl, sl);
            let ccm = f.in_range(cc, 1, 4);
            let h = f.mand(long, e);
            let h = f.mand(h, ccm);
            f.ret_if(h, 1)?;
        }
        Ok(f.c(0))
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Campaign template rendering (v3 `render_template` + `parse_spintax`).
// ---------------------------------------------------------------------------------------------

/// Appends byte `b` to the render buffer `t0[..n]`; past [`TPL_MAX_LEN`] ends the function with
/// [`TPL_LONG`].
fn tpl_put(f: &mut Fb<'_>, t0: V, n: crate::ir::Var, b: V) -> R<()> {
    let nv = f.get(n);
    let full = f.gek(nv, TPL_MAX_LEN);
    f.ret_if(full, TPL_LONG)?;
    let p = f.add(t0, nv);
    f.st8(JOUT, p, b);
    f.inc(n, 1);
    Ok(())
}

fn define_tpl(m: &mut Module, rt: &Rt) -> R<()> {
    // Last member of the object `vars` whose trimmed key equals `token` (ASCII case-insensitive):
    // the node of its value, `-1` when absent. Members are `key, value` node pairs after the
    // object node; allocations made while comparing are released.
    m.define(rt.tpl_get, |f| {
        let vars = arg(f, 0);
        let tok = arg(f, 1);
        let none = f.ltk(vars, 0);
        f.ret_if(none, -1)?;
        let end = f.call(rt.j.next, &[vars])?;
        let mark = f.ld64k(ST, W_BUMP);
        let first = f.addk(vars, 1);
        let p = f.var(first)?;
        let hit = f.vark(-1)?;
        f.loop_(LOOP_MAX, |f, lp| {
            let pv = f.get(p);
            let done = f.ge(pv, end);
            f.break_if(lp, done)?;
            let val = f.call(rt.j.next, &[pv])?;
            let ks = str_of(f, rt, pv)?;
            let ok = f.gek(ks, 0);
            f.if_(ok, |f| {
                let kt = f.call(rt.trim, &[ks])?;
                let same = f.call(rt.eq_ci, &[tok, kt])?;
                let same = f.truthy(same);
                f.if_(same, |f| {
                    f.set(hit, val);
                    Ok(())
                })
            })?;
            f.st64k(ST, W_BUMP, mark);
            let nx = f.call(rt.j.next, &[val])?;
            f.set(p, nx);
            Ok(())
        })?;
        Ok(f.get(hit))
    })?;

    // Spintax, in place on `json.out[off..off+n)`: the first `}` from `start`, the last `{`
    // before it, one `|` piece chosen by an LCG over `seed`, and the scan restarts at the `{`.
    // An unmatched brace stays as written.
    m.define(rt.tpl_spin, |f| {
        let off = arg(f, 0);
        let n0 = arg(f, 1);
        let seed = arg(f, 2);
        let n = f.var(n0)?;
        let start = f.vark(0)?;
        let s0 = f.andk(seed, 0x7fff_ffff);
        let sd = f.var(s0)?;
        f.loop_(TPL_MAX_LEN + 2, |f, lp| {
            let nv = f.get(n);
            // First `}` at or after `start`.
            let c = f.vark(-1)?;
            let sv = f.get(start);
            let q = f.var(sv)?;
            f.loop_(TPL_MAX_LEN + 2, |f, lp2| {
                let qv = f.get(q);
                let end = f.ge(qv, nv);
                f.break_if(lp2, end)?;
                let at = f.add(off, qv);
                let b = f.ld8(JOUT, at);
                let hit = f.eqk(b, i64::from(b'}'));
                f.if_(hit, |f| {
                    f.set(c, qv);
                    f.break_(lp2)
                })?;
                f.inc(q, 1);
                Ok(())
            })?;
            let cv = f.get(c);
            let nocl = f.ltk(cv, 0);
            f.break_if(lp, nocl)?;
            // Last `{` before it.
            let o = f.vark(-1)?;
            let r = f.var(cv)?;
            f.loop_(TPL_MAX_LEN + 2, |f, lp2| {
                let rv = f.get(r);
                let end = f.lek(rv, 0);
                f.break_if(lp2, end)?;
                f.inc(r, -1);
                let rv = f.get(r);
                let at = f.add(off, rv);
                let b = f.ld8(JOUT, at);
                let hit = f.eqk(b, i64::from(b'{'));
                f.if_(hit, |f| {
                    f.set(o, rv);
                    f.break_(lp2)
                })?;
                Ok(())
            })?;
            let ov = f.get(o);
            let noop = f.ltk(ov, 0);
            f.if_(noop, |f| {
                let cv = f.get(c);
                let nx = f.addk(cv, 1);
                f.set(start, nx);
                f.continue_(lp)
            })?;
            // Number of pieces.
            let k = f.vark(1)?;
            let w = f.addk(ov, 1);
            let wv = f.var(w)?;
            f.loop_(TPL_MAX_LEN + 2, |f, lp2| {
                let a = f.get(wv);
                let end = f.ge(a, cv);
                f.break_if(lp2, end)?;
                let at = f.add(off, a);
                let b = f.ld8(JOUT, at);
                let bar = f.eqk(b, i64::from(b'|'));
                f.if_(bar, |f| {
                    f.inc(k, 1);
                    Ok(())
                })?;
                f.inc(wv, 1);
                Ok(())
            })?;
            // Next pseudo-random pick.
            let s1 = f.get(sd);
            let m1 = f.mulk(s1, 1_103_515_245);
            let a1 = f.addk(m1, 12_345);
            let s2 = f.andk(a1, 0x7fff_ffff);
            f.set(sd, s2);
            let hi = f.shrk(s2, 16);
            let kv = f.get(k);
            let quo = f.div(hi, kv);
            let back = f.mul(quo, kv);
            let pick = f.sub(hi, back);
            // Bounds of the picked piece.
            let ps = f.var(w)?;
            let pe = f.var(cv)?;
            let pi = f.vark(0)?;
            let z = f.var(w)?;
            f.loop_(TPL_MAX_LEN + 2, |f, lp2| {
                let a = f.get(z);
                let end = f.ge(a, cv);
                f.break_if(lp2, end)?;
                let at = f.add(off, a);
                let b = f.ld8(JOUT, at);
                let bar = f.eqk(b, i64::from(b'|'));
                f.if_(bar, |f| {
                    let cur = f.get(pi);
                    let mine = f.eq(cur, pick);
                    f.if_else(
                        mine,
                        |f| {
                            f.set(pe, a);
                            f.break_(lp2)
                        },
                        |f| {
                            f.inc(pi, 1);
                            let nx = f.addk(a, 1);
                            f.set(ps, nx);
                            Ok(())
                        },
                    )
                })?;
                f.inc(z, 1);
                Ok(())
            })?;
            let psv = f.get(ps);
            let pev = f.get(pe);
            let plen = f.sub(pev, psv);
            // Copy the piece over `{`, then pull the tail left.
            let zero = f.c(0);
            let src0 = f.add(off, psv);
            let dst0 = f.add(off, ov);
            f.for_range(zero, plen, |f, i, _| {
                let iv = f.get(i);
                let sa = f.add(src0, iv);
                let b = f.ld8(JOUT, sa);
                let da = f.add(dst0, iv);
                f.st8(JOUT, da, b);
                Ok(())
            })?;
            let c1 = f.addk(cv, 1);
            let tail = f.sub(nv, c1);
            let tsrc = f.add(off, c1);
            let dd = f.add(ov, plen);
            let tdst = f.add(off, dd);
            f.for_range(zero, tail, |f, i, _| {
                let iv = f.get(i);
                let sa = f.add(tsrc, iv);
                let b = f.ld8(JOUT, sa);
                let da = f.add(tdst, iv);
                f.st8(JOUT, da, b);
                Ok(())
            })?;
            let nn = f.add(dd, tail);
            f.set(n, nn);
            f.set(start, ov);
            Ok(())
        })?;
        Ok(f.get(n))
    })?;
    m.define(rt.render_tpl, |f| {
        let tpl = arg(f, 0);
        let vars = arg(f, 1);
        let seed = arg(f, 2);
        let none = f.ltk(tpl, 0);
        f.ret_if(none, -1)?;
        let len = slen(f, tpl);
        let toff = soff(f, tpl);
        let long = f.gtk(len, TPL_MAX_LEN);
        f.ret_if(long, TPL_LONG)?;
        // `vars` must be absent or an object of strings.
        let hasv = f.gek(vars, 0);
        f.if_(hasv, |f| {
            let k = kind(f, rt, vars)?;
            let bad = f.nek(k, 7);
            f.ret_if(bad, TPL_BADVARS)?;
            let end = f.call(rt.j.next, &[vars])?;
            let first = f.addk(vars, 1);
            let p = f.var(first)?;
            f.loop_(LOOP_MAX, |f, lp| {
                let pv = f.get(p);
                let done = f.ge(pv, end);
                f.break_if(lp, done)?;
                let val = f.call(rt.j.next, &[pv])?;
                let vk = kind(f, rt, val)?;
                let nstr = f.nek(vk, 5);
                f.ret_if(nstr, TPL_BADVARS)?;
                let nx = f.call(rt.j.next, &[val])?;
                f.set(p, nx);
                Ok(())
            })
        })?;
        // Substitution into a fixed buffer.
        let cap = f.c(TPL_MAX_LEN);
        let t0 = f.call(rt.bump, &[cap])?;
        let i = f.vark(0)?;
        let n = f.vark(0)?;
        f.loop_(TPL_MAX_LEN + 2, |f, lp| {
            let iv = f.get(i);
            let done = f.ge(iv, len);
            f.break_if(lp, done)?;
            let pa = f.add(toff, iv);
            let b = f.ld8(JOUT, pa);
            let open = f.eqk(b, i64::from(b'['));
            let handled = f.vark(0)?;
            f.if_(open, |f| {
                // `[token]`: a `[` or a newline before the `]` breaks the token.
                let j = f.var(iv)?;
                let close = f.vark(-1)?;
                f.loop_(TPL_MAX_LEN + 2, |f, lp2| {
                    f.inc(j, 1);
                    let jv = f.get(j);
                    let end = f.ge(jv, len);
                    f.break_if(lp2, end)?;
                    let at = f.add(toff, jv);
                    let c = f.ld8(JOUT, at);
                    let stop = byte_in(f, c, b"[\n]");
                    f.if_(stop, |f| {
                        let isr = f.eqk(c, i64::from(b']'));
                        f.if_(isr, |f| {
                            f.set(close, jv);
                            Ok(())
                        })?;
                        f.break_(lp2)
                    })
                })?;
                let cv = f.get(close);
                let found = f.gek(cv, 0);
                f.if_(found, |f| {
                    let a = f.addk(iv, 1);
                    let tl = f.sub(cv, a);
                    let tstart = f.add(toff, a);
                    let raw = spack(f, tstart, tl);
                    let tok = f.call(rt.trim, &[raw])?;
                    let node = f.call(rt.tpl_get, &[vars, tok])?;
                    let hit = f.gek(node, 0);
                    f.if_(hit, |f| {
                        let mark = f.ld64k(ST, W_BUMP);
                        let vs = str_of(f, rt, node)?;
                        let vl = slen(f, vs);
                        let vo = soff(f, vs);
                        let z = f.c(0);
                        f.for_range(z, vl, |f, q, _| {
                            let qv = f.get(q);
                            let sa = f.add(vo, qv);
                            let bb = f.ld8(JOUT, sa);
                            tpl_put(f, t0, n, bb)
                        })?;
                        f.st64k(ST, W_BUMP, mark);
                        let nx = f.addk(cv, 1);
                        f.set(i, nx);
                        f.setk(handled, 1);
                        Ok(())
                    })
                })
            })?;
            let hv = f.get(handled);
            let plain = f.eqk(hv, 0);
            f.if_(plain, |f| {
                tpl_put(f, t0, n, b)?;
                f.inc(i, 1);
                Ok(())
            })
        })?;
        // Brace depth after substitution (so braces introduced by `vars` are bounded too).
        let nv = f.get(n);
        let d = f.vark(0)?;
        let mx = f.vark(0)?;
        let z = f.c(0);
        f.for_range(z, nv, |f, q, _| {
            let qv = f.get(q);
            let at = f.add(t0, qv);
            let b = f.ld8(JOUT, at);
            let open = f.eqk(b, i64::from(b'{'));
            f.if_(open, |f| {
                f.inc(d, 1);
                let dv = f.get(d);
                let m0 = f.get(mx);
                let up = f.gt(dv, m0);
                f.if_(up, |f| {
                    f.set(mx, dv);
                    Ok(())
                })
            })?;
            let close = f.eqk(b, i64::from(b'}'));
            f.if_(close, |f| {
                let dv = f.get(d);
                let pos = f.gtk(dv, 0);
                f.if_(pos, |f| {
                    f.inc(d, -1);
                    Ok(())
                })
            })
        })?;
        let mxv = f.get(mx);
        let deep = f.gtk(mxv, TPL_MAX_DEPTH);
        f.if_(deep, |f| {
            f.st64k(ST, W_BUMP, t0);
            f.retk(TPL_DEEP);
            Ok(())
        })?;
        // The rendered text is the last allocation: give back the unused tail of the buffer.
        let n2 = f.call(rt.tpl_spin, &[t0, nv, seed])?;
        let end = f.add(t0, n2);
        f.st64k(ST, W_BUMP, end);
        Ok(spack(f, t0, n2))
    })?;
    Ok(())
}
