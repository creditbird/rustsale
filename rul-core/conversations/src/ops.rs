//! Request handling: the two C exports, their `op` / `channel` dispatch and the operations.
//!
//! Every request is a JSON object. `nowMs` (optional, Unix milliseconds) is the host clock
//! used by every "fall back to now" rule, so the module itself stays `CAP_NONE`.

use crate::gen::{IN, JOUT, OUT, ST, ST_WORDS};
use crate::ir::{CExport, Elem, Fb, Fid, IrError, Module, M, V};
use crate::rt::{
    eq_lit, first_present, for_each, key, keyp, kind, lit, mval, obool, oi64, ojs, onode, s_lit,
    sget, slen, starts_lit, str_of, Rt, ERR_INVALID_REQUEST, KEY_SCRATCH, W_BUMP, W_ERR, W_NOW,
    W_OUT,
};

type R<T> = Result<T, IrError>;

/// Exported C symbol of the utility entry point.
pub const SYM_UTIL: &str = "rustsale_conv_util";
/// Exported C symbol of the message normalizer entry point.
pub const SYM_NORMALIZE: &str = "rustsale_conv_normalize";

/// Writes `,` before every element but the first.
fn comma(f: &mut Fb<'_>, rt: &Rt, i: V) -> R<()> {
    let later = f.gtk(i, 0);
    f.if_(later, |f| lit(f, rt, ","))
}

/// Writes `s` as a JSON string, or `null`.
fn ostr(f: &mut Fb<'_>, rt: &Rt, s: V) -> R<()> {
    ojs(f, rt, s)
}

/// Ids of the shared request plumbing.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Io {
    pub(crate) begin: Fid,
    pub(crate) finish: Fid,
}

pub(crate) fn define_io(m: &mut Module, rt: &Rt) -> R<Io> {
    let io = Io {
        begin: m.declare("begin", 0, "() -> 1/0; resets state and parses the request"),
        finish: m.declare("finish", 0, "() -> output length or the first error code"),
    };
    m.define(io.begin, |f| {
        let n = f.c(ST_WORDS);
        f.rnew(ST, Elem::I64, n);
        let b = f.c(KEY_SCRATCH);
        f.st64k(ST, W_BUMP, b);
        let ok = f.call(rt.load_in, &[])?;
        let bad = f.eqk(ok, 0);
        f.if_(bad, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        // `json.out[0..KEY_SCRATCH)` holds lookup keys.
        let l = f.rlen(JOUT);
        let short = f.ltk(l, KEY_SCRATCH);
        f.if_(short, |f| {
            let k = f.c(KEY_SCRATCH);
            let d = f.sub(k, l);
            f.rgrow(JOUT, d);
            Ok(())
        })?;
        let z = f.c(0);
        let k = kind(f, rt, z)?;
        let not_obj = f.nek(k, 7);
        f.if_(not_obj, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        let nv = key(f, rt, z, "nowMs")?;
        let has = f.gek(nv, 0);
        f.if_(has, |f| {
            let k = kind(f, rt, nv)?;
            let num = f.eqk(k, 4);
            f.if_(num, |f| {
                let v = f.call(rt.j.read_i64, &[nv])?;
                f.st64k(crate::gen::ST, W_NOW, v);
                Ok(())
            })
        })?;
        Ok(f.c(1))
    })?;
    m.define(io.finish, |f| {
        let e = f.ld64k(ST, W_ERR);
        let has = f.nek(e, 0);
        // RUSTSALE_E_*: nothing written. Clear the partial document (the cursor never passes
        // the caller buffer, so this walks at most `BUF_MAX` bytes).
        f.if_(has, |f| {
            let z = f.c(0);
            let n = f.ld64k(ST, W_OUT);
            f.for_range(z, n, |f, i, _| {
                let iv = f.get(i);
                let zero = f.c(0);
                f.st8(OUT, iv, zero);
                Ok(())
            })?;
            Ok(())
        })?;
        f.ret_v_if(has, e)?;
        Ok(f.ld64k(ST, W_OUT))
    })?;
    Ok(io)
}

/// Declares one `() -> 0` operation.
fn op(m: &mut Module, name: &str, doc: &str) -> Fid {
    m.declare(name, 0, doc)
}

/// Root object and its `input` member.
fn input(f: &mut Fb<'_>, rt: &Rt) -> R<V> {
    let z = f.c(0);
    key(f, rt, z, "input")
}

/// Spare `ST` word: second result of [`Hx::fb_from_messages`] (the name node).
pub const W_AUX: i64 = 5;

/// Shared helper functions used by several operations.
#[derive(Debug, Clone, Copy)]
pub struct Hx {
    /// `(S) -> 0..=3 | -1`: `Channel::from_str` (zalo, whatsapp, messenger, email).
    pub chan: Fid,
    /// `(node, page S) -> 1/0`: `id != page_id && !id.trim().is_empty()`.
    pub fb_cand: Fid,
    /// `(participants, page S) -> node | -1`: `find_customer_participant`.
    pub fb_participant: Fid,
    /// `(messages, page S) -> S | -1`: `find_customer_from_messages`; name node in `ST[W_AUX]`.
    pub fb_from_messages: Fid,
    /// `(attachment) -> S`: `FacebookMessengerNormalizer::detect_attachment_type`.
    pub fb_detect: Fid,
    /// `(node | -1, mask) -> 0`: sticky `-100` unless the node's shape is in `mask` ([`ty`]).
    pub chk: Fid,
    /// `(node | -1) -> 0`: sticky `-100` when a string node does not unescape to UTF-8 (a lone
    /// `\uD800..\uDFFF` surrogate), like serde_json reading it into a `String`.
    pub utf8: Fid,
}

/// Allowed JSON shapes of a request member, as a bit mask over `json_tape` node kinds
/// (bit 0: absent). serde reads a `String` as [`ty::STR`], an `Option<String>` as
/// `ty::STR | ty::OPT`, a `#[serde(default)] Vec<_>` as `ty::ARR | ty::ABSENT`.
pub mod ty {
    /// Member absent (or its parent is not an object).
    pub const ABSENT: i64 = 1 << 0;
    /// JSON `null`.
    pub const NULL: i64 = 1 << 1;
    /// `true` / `false`.
    pub const BOOL: i64 = (1 << 2) | (1 << 3);
    /// Any JSON number.
    pub const NUM: i64 = 1 << 4;
    /// JSON string.
    pub const STR: i64 = 1 << 5;
    /// JSON array.
    pub const ARR: i64 = 1 << 6;
    /// JSON object.
    pub const OBJ: i64 = 1 << 7;
    /// serde `Option<_>`: absent or `null` is accepted.
    pub const OPT: i64 = ABSENT | NULL;
}

/// Sticky `-100` unless `obj[name]` has one of the shapes in `mask` (see [`ty`]).
fn need(f: &mut Fb<'_>, rt: &Rt, hx: &Hx, obj: V, name: &str, mask: i64) -> R<()> {
    let n = keyp(f, rt, obj, name)?;
    let mk = f.c(mask);
    f.call(hx.chk, &[n, mk])?;
    Ok(())
}

/// [`need`] for every `(name, mask)` pair.
fn need_all(f: &mut Fb<'_>, rt: &Rt, hx: &Hx, obj: V, fields: &[(&str, i64)]) -> R<()> {
    for (name, mask) in fields {
        need(f, rt, hx, obj, name, *mask)?;
    }
    Ok(())
}

/// Sticky `-100` unless every element of array node `arr` has a shape in `mask`.
fn need_each(f: &mut Fb<'_>, rt: &Rt, hx: &Hx, arr: V, mask: i64) -> R<()> {
    for_each(f, rt, arr, |f, _, e| {
        let mk = f.c(mask);
        f.call(hx.chk, &[e, mk])?;
        Ok(())
    })
}

/// Sticky `-100` when a string member `obj[name]` has a lone surrogate (see [`Hx::utf8`]).
fn need_utf8(f: &mut Fb<'_>, rt: &Rt, hx: &Hx, obj: V, names: &[&str]) -> R<()> {
    for name in names {
        let n = keyp(f, rt, obj, name)?;
        f.call(hx.utf8, &[n])?;
    }
    Ok(())
}

/// Channel names in `Channel` order.
pub const CHANNELS: [&str; 4] = ["zalo", "whatsapp", "messenger", "email"];

fn define_helpers(m: &mut Module, rt: &Rt) -> R<Hx> {
    let hx = Hx {
        chan: m.declare("channel_code", 1, "(S) -> 0..3 | -1; Channel::from_str"),
        fb_cand: m.declare("fb_cand", 2, "(node, page S) -> 1/0; customer id candidate"),
        fb_participant: m.declare("fb_participant", 2, "(arr, page S) -> node | -1"),
        fb_from_messages: m.declare("fb_from_messages", 2, "(arr, page S) -> S | -1"),
        fb_detect: m.declare("fb_detect", 1, "(attachment) -> S; detect_attachment_type"),
        chk: m.declare(
            "chk",
            2,
            "(node|-1, mask) -> 0; -100 unless the shape is in mask",
        ),
        utf8: m.declare(
            "utf8_chk",
            1,
            "(node|-1) -> 0; -100 if a string node has a lone surrogate escape",
        ),
    };
    m.define(hx.utf8, |f| {
        let n = crate::rt::arg(f, 0);
        let neg = f.ltk(n, 0);
        f.ret_if(neg, 0)?;
        let k = kind(f, rt, n)?;
        let not_s = f.nek(k, 5);
        f.ret_if(not_s, 0)?;
        // `str_of` sets the sticky -100 when `json::unescape_str` refuses the escapes; the
        // decoded bytes are not needed, so the scratch arena is given back.
        let mark = f.ld64k(ST, W_BUMP);
        str_of(f, rt, n)?;
        f.st64k(ST, W_BUMP, mark);
        Ok(f.c(0))
    })?;
    m.define(hx.chk, |f| {
        let n = crate::rt::arg(f, 0);
        let mask = crate::rt::arg(f, 1);
        let k = f.vark(0)?;
        let some = f.gek(n, 0);
        f.if_(some, |f| {
            let kn = kind(f, rt, n)?;
            f.set(k, kn);
            Ok(())
        })?;
        let kv = f.get(k);
        for bit in 0..=7i64 {
            let hit = f.eqk(kv, bit);
            let allowed = f.andk(mask, 1 << bit);
            let refused = f.eqk(allowed, 0);
            let bad = f.mand(hit, refused);
            f.if_(bad, |f| {
                let c = f.c(ERR_INVALID_REQUEST);
                f.call(rt.err, &[c])?;
                Ok(())
            })?;
        }
        Ok(f.c(0))
    })?;
    m.define(hx.chan, |f| {
        let s = crate::rt::arg(f, 0);
        for (i, name) in CHANNELS.iter().enumerate() {
            let hit = eq_lit(f, rt, s, name)?;
            f.ret_if(hit, i as i64)?;
        }
        Ok(f.c(-1))
    })?;
    m.define(hx.fb_cand, |f| {
        let n = crate::rt::arg(f, 0);
        let page = crate::rt::arg(f, 1);
        let id = sget(f, rt, n, "id")?;
        let none = f.ltk(id, 0);
        f.ret_if(none, 0)?;
        let same = f.call(rt.eq, &[id, page])?;
        let same = f.truthy(same);
        f.ret_if(same, 0)?;
        let t = f.call(rt.trim, &[id])?;
        let l = slen(f, t);
        let blank = f.eqk(l, 0);
        f.ret_if(blank, 0)?;
        Ok(f.c(1))
    })?;
    m.define(hx.fb_participant, |f| {
        let arr = crate::rt::arg(f, 0);
        let page = crate::rt::arg(f, 1);
        for_each(f, rt, arr, |f, _, e| {
            let ok = f.call(hx.fb_cand, &[e, page])?;
            let ok = f.truthy(ok);
            f.ret_v_if(ok, e)
        })?;
        Ok(f.c(-1))
    })?;
    m.define(hx.fb_from_messages, |f| {
        let arr = crate::rt::arg(f, 0);
        let page = crate::rt::arg(f, 1);
        for_each(f, rt, arr, |f, _, msg| {
            let from = key(f, rt, msg, "from")?;
            let ok = f.call(hx.fb_cand, &[from, page])?;
            let ok = f.truthy(ok);
            f.if_(ok, |f| {
                let nm = keyp(f, rt, from, "name")?;
                f.st64k(ST, W_AUX, nm);
                let id = sget(f, rt, from, "id")?;
                let t = f.call(rt.trim, &[id])?;
                f.ret(t);
                Ok(())
            })?;
            let to = key(f, rt, msg, "to")?;
            let data = key(f, rt, to, "data")?;
            for_each(f, rt, data, |f, _, r| {
                let ok = f.call(hx.fb_cand, &[r, page])?;
                let ok = f.truthy(ok);
                f.if_(ok, |f| {
                    let nm = keyp(f, rt, r, "name")?;
                    f.st64k(ST, W_AUX, nm);
                    let id = sget(f, rt, r, "id")?;
                    let t = f.call(rt.trim, &[id])?;
                    f.ret(t);
                    Ok(())
                })
            })
        })?;
        Ok(f.c(-1))
    })?;
    m.define(hx.fb_detect, |f| {
        let a = crate::rt::arg(f, 0);
        let img = key(f, rt, a, "image_data")?;
        let h = f.gek(img, 0);
        f.if_(h, |f| {
            let r = s_lit(f, rt, "image")?;
            f.ret(r);
            Ok(())
        })?;
        let vid = key(f, rt, a, "video_data")?;
        let h = f.gek(vid, 0);
        f.if_(h, |f| {
            let r = s_lit(f, rt, "video")?;
            f.ret(r);
            Ok(())
        })?;
        let mime = sget(f, rt, a, "mime_type")?;
        for (p, out) in [
            ("image/", "image"),
            ("video/", "video"),
            ("audio/", "audio"),
        ] {
            let hit = starts_lit(f, rt, mime, p)?;
            f.if_(hit, |f| {
                let r = s_lit(f, rt, out)?;
                f.ret(r);
                Ok(())
            })?;
        }
        s_lit(f, rt, "file")
    })?;
    Ok(hx)
}

// ---------------------------------------------------------------------------------------------
// Utility operations.
// ---------------------------------------------------------------------------------------------

fn define_util_ops(m: &mut Module, rt: &Rt, hx: &Hx) -> R<Vec<(&'static str, Fid)>> {
    let phone_digits = op(
        m,
        "op_phone_digits",
        "normalize_phone_digits + is_vn_mobile",
    );
    m.define(phone_digits, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "phones")?;
        need_each(f, rt, hx, arr, ty::STR)?;
        lit(f, rt, "{\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            lit(f, rt, "{\"raw\":")?;
            onode(f, rt, e)?;
            let s = str_of(f, rt, e)?;
            lit(f, rt, ",\"normalizedDigits\":")?;
            let d = f.call(rt.phone_digits, &[s])?;
            ostr(f, rt, d)?;
            lit(f, rt, ",\"isVnMobile\":")?;
            let v = f.call(rt.is_vn_mobile, &[s])?;
            obool(f, rt, v)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let e164 = op(m, "op_e164", "normalize_e164");
    m.define(e164, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "cases")?;
        lit(f, rt, "{\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            let raw = keyp(f, rt, e, "raw")?;
            let dc = keyp(f, rt, e, "defaultCountry")?;
            lit(f, rt, "{\"raw\":")?;
            onode(f, rt, raw)?;
            lit(f, rt, ",\"defaultCountry\":")?;
            onode(f, rt, dc)?;
            let rs = str_of(f, rt, raw)?;
            let cs = str_of(f, rt, dc)?;
            let r = f.call(rt.e164, &[rs, cs])?;
            lit(f, rt, ",\"e164\":")?;
            ostr(f, rt, r)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let jid = op(m, "op_jid", "WhatsApp JID / LID helpers");
    m.define(jid, |f| {
        let inp = input(f, rt)?;
        let p = sget(f, rt, inp, "phoneToDirectJidInput")?;
        let j = f.call(rt.phone_to_jid, &[p])?;
        lit(f, rt, "{\"phoneToDirectJid\":")?;
        ostr(f, rt, j)?;
        let arr = key(f, rt, inp, "jids")?;
        need_each(f, rt, hx, arr, ty::STR)?;
        need(f, rt, hx, inp, "phoneToDirectJidInput", ty::STR | ty::OPT)?;
        lit(f, rt, ",\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            let s = str_of(f, rt, e)?;
            lit(f, rt, "{\"jid\":")?;
            onode(f, rt, e)?;
            let a = crate::rt::ends_lit(f, rt, s, "@s.whatsapp.net")?;
            let b = crate::rt::ends_lit(f, rt, s, "@c.us")?;
            let d = f.mor(a, b);
            let d = mval(f, d)?;
            lit(f, rt, ",\"isDirect\":")?;
            obool(f, rt, d)?;
            let g = crate::rt::ends_lit(f, rt, s, "@g.us")?;
            let g = mval(f, g)?;
            lit(f, rt, ",\"isGroup\":")?;
            obool(f, rt, g)?;
            let l = f.call(rt.is_lid, &[s])?;
            lit(f, rt, ",\"isLid\":")?;
            obool(f, rt, l)?;
            let ph = f.call(rt.jid_to_phone, &[s])?;
            lit(f, rt, ",\"jidToPhone\":")?;
            ostr(f, rt, ph)?;
            let lu = f.call(rt.lid_user, &[s])?;
            lit(f, rt, ",\"lidUser\":")?;
            ostr(f, rt, lu)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let zalo_target = op(m, "op_zalo_target", "is_valid_zalo_lead_target");
    m.define(zalo_target, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "pairs")?;
        lit(f, rt, "{\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            let ph = keyp(f, rt, e, "phone")?;
            let uid = keyp(f, rt, e, "zaloUid")?;
            lit(f, rt, "{\"phone\":")?;
            onode(f, rt, ph)?;
            lit(f, rt, ",\"zaloUid\":")?;
            onode(f, rt, uid)?;
            let us = str_of(f, rt, uid)?;
            let ps = str_of(f, rt, ph)?;
            let v = f.call(rt.zuid_valid, &[us])?;
            let r = f.var(v)?;
            let no = f.eqk(v, 0);
            f.if_(no, |f| {
                let w = f.call(rt.is_vn_mobile, &[ps])?;
                f.set(r, w);
                Ok(())
            })?;
            lit(f, rt, ",\"isValid\":")?;
            let rv = f.get(r);
            obool(f, rt, rv)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let resolve_mime = m.declare("resolve_mime", 2, "(media_type S, raw_mime S|-1) -> S");
    m.define(resolve_mime, |f| {
        let mt = crate::rt::arg(f, 0);
        let raw = crate::rt::arg(f, 1);
        let t = f.call(rt.trim, &[raw])?;
        let has = f.gek(t, 0);
        f.if_(has, |f| {
            let l = slen(f, t);
            let some = f.gtk(l, 0);
            f.ret_v_if(some, t)
        })?;
        let tm = f.call(rt.trim, &[mt])?;
        let low = f.call(rt.lower, &[tm])?;
        for (k, v) in [
            ("image", "image/jpeg"),
            ("video", "video/mp4"),
            ("audio", "audio/mpeg"),
        ] {
            let hit = eq_lit(f, rt, low, k)?;
            f.if_(hit, |f| {
                let r = s_lit(f, rt, v)?;
                f.ret(r);
                Ok(())
            })?;
        }
        s_lit(f, rt, "application/octet-stream")
    })?;

    let reaction = m.declare("reaction", 1, "(S) -> S; normalize_reaction_emoji");
    m.define(reaction, |f| {
        let s = crate::rt::arg(f, 0);
        let t = f.call(rt.trim, &[s])?;
        let table: [(&[&str], &str); 6] = [
            (
                &["heart", "\u{2764}\u{fe0f}", "\u{2764}"],
                "\u{2764}\u{fe0f}",
            ),
            (&["like", "\u{1f44d}"], "\u{1f44d}"),
            (&["haha", "\u{1f606}", "\u{1f602}"], "\u{1f602}"),
            (&["wow", "\u{1f62e}"], "\u{1f62e}"),
            (&["cry", "\u{1f62d}", "\u{1f622}"], "\u{1f622}"),
            (&["angry", "\u{1f621}"], "\u{1f621}"),
        ];
        for (keys, out) in table {
            for k in keys {
                let hit = eq_lit(f, rt, t, k)?;
                f.if_(hit, |f| {
                    let r = s_lit(f, rt, out)?;
                    f.ret(r);
                    Ok(())
                })?;
            }
        }
        Ok(t)
    })?;

    let mime_reaction = op(
        m,
        "op_mime_reaction",
        "resolve_mime_type + normalize_reaction_emoji",
    );
    m.define(mime_reaction, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "mimeInputs")?;
        lit(f, rt, "{\"mimeResults\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            let mt = keyp(f, rt, e, "mediaType")?;
            let raw = keyp(f, rt, e, "rawMime")?;
            lit(f, rt, "{\"mediaType\":")?;
            onode(f, rt, mt)?;
            lit(f, rt, ",\"rawMime\":")?;
            onode(f, rt, raw)?;
            let ms = str_of(f, rt, mt)?;
            let rs = str_of(f, rt, raw)?;
            let r = f.call(resolve_mime, &[ms, rs])?;
            lit(f, rt, ",\"resolvedMime\":")?;
            ostr(f, rt, r)?;
            lit(f, rt, "}")
        })?;
        let arr = key(f, rt, inp, "reactionInputs")?;
        lit(f, rt, "],\"reactionResults\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            lit(f, rt, "{\"raw\":")?;
            onode(f, rt, e)?;
            let s = str_of(f, rt, e)?;
            let r = f.call(reaction, &[s])?;
            lit(f, rt, ",\"canonicalEmoji\":")?;
            ostr(f, rt, r)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let channel_parse = op(m, "op_channel_parse", "Channel::from_str");
    m.define(channel_parse, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "channels")?;
        lit(f, rt, "{\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            lit(f, rt, "{\"input\":")?;
            onode(f, rt, e)?;
            let s = str_of(f, rt, e)?;
            let c = f.call(hx.chan, &[s])?;
            let ok = f.gek(c, 0);
            f.if_else(
                ok,
                |f| {
                    lit(f, rt, ",\"ok\":true,\"canonical\":")?;
                    ostr(f, rt, s)
                },
                |f| {
                    lit(f, rt, ",\"ok\":false,\"error\":")?;
                    let p = s_lit(f, rt, "unknown channel: ")?;
                    let msg = f.call(rt.cat, &[p, s])?;
                    ostr(f, rt, msg)
                },
            )?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let channel_filter = op(
        m,
        "op_channel_filter",
        "channel-set filter over already loaded rows",
    );
    m.define(channel_filter, |f| {
        let inp = input(f, rt)?;
        let set = key(f, rt, inp, "channels")?;
        let mask = f.vark(0)?;
        // Every requested name must parse; the first bad one fails the request like the API.
        for_each(f, rt, set, |f, _, e| {
            let s = str_of(f, rt, e)?;
            let c = f.call(hx.chan, &[s])?;
            let bad = f.ltk(c, 0);
            f.if_(bad, |f| {
                lit(f, rt, "{\"ok\":false,\"error\":")?;
                let p = s_lit(f, rt, "unknown channel: ")?;
                let e = f.var(s)?;
                let none = f.ltk(s, 0);
                f.if_(none, |f| {
                    let x = s_lit(f, rt, "")?;
                    f.set(e, x);
                    Ok(())
                })?;
                let ev = f.get(e);
                let msg = f.call(rt.cat, &[p, ev])?;
                ostr(f, rt, msg)?;
                lit(f, rt, "}")?;
                f.retk(0);
                Ok(())
            })?;
            for k in 0..CHANNELS.len() as i64 {
                let hit = f.eqk(c, k);
                f.if_(hit, |f| {
                    let cur = f.get(mask);
                    let bit = f.c(1 << k);
                    let nv = f.or(cur, bit);
                    f.set(mask, nv);
                    Ok(())
                })?;
            }
            Ok(())
        })?;
        let items = key(f, rt, inp, "items")?;
        let n = f.vark(0)?;
        lit(f, rt, "{\"ok\":true,\"items\":[")?;
        for_each(f, rt, items, |f, _, it| {
            let ch = sget(f, rt, it, "channel")?;
            let c = f.call(hx.chan, &[ch])?;
            let keep = f.vark(0)?;
            for k in 0..CHANNELS.len() as i64 {
                let is_k = f.eqk(c, k);
                f.if_(is_k, |f| {
                    let mv = f.get(mask);
                    let b = f.andk(mv, 1 << k);
                    f.set(keep, b);
                    Ok(())
                })?;
            }
            let kv = f.get(keep);
            let hit = f.truthy(kv);
            f.if_(hit, |f| {
                let nv = f.get(n);
                comma(f, rt, nv)?;
                f.inc(n, 1);
                onode(f, rt, it)
            })
        })?;
        lit(f, rt, "],\"count\":")?;
        let nv = f.get(n);
        oi64(f, rt, nv)?;
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;

    let wa_timestamp = op(
        m,
        "op_wa_timestamp",
        "WhatsAppNormalizer::normalize_iso_timestamp",
    );
    m.define(wa_timestamp, |f| {
        let inp = input(f, rt)?;
        for (name, pre) in [
            ("deterministic", "{\"deterministic\":["),
            ("fallbacks", "],\"fallbacks\":["),
        ] {
            let arr = key(f, rt, inp, name)?;
            lit(f, rt, pre)?;
            for_each(f, rt, arr, |f, i, e| {
                comma(f, rt, i)?;
                lit(f, rt, "{\"input\":")?;
                onode(f, rt, e)?;
                let s = str_of(f, rt, e)?;
                let r = f.call(rt.wa_ts, &[s])?;
                lit(f, rt, ",\"normalized\":")?;
                ostr(f, rt, r)?;
                lit(f, rt, "}")
            })?;
        }
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let resolve_lead = op(
        m,
        "op_resolve_lead",
        "WhatsAppNormalizer::resolve_lead_by_phone_in",
    );
    m.define(resolve_lead, |f| {
        let inp = input(f, rt)?;
        let z = f.c(0);
        let leads = key(f, rt, z, "leads")?;
        let arr = key(f, rt, inp, "queries")?;
        need_each(f, rt, hx, arr, ty::STR)?;
        lit(f, rt, "{\"results\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            lit(f, rt, "{\"query\":")?;
            onode(f, rt, e)?;
            let s = str_of(f, rt, e)?;
            let tg = f.call(rt.lookup_digits, &[s])?;
            let found = f.vark(0)?;
            let id = f.vark(0)?;
            let multi = f.vark(0)?;
            let has_t = f.gek(tg, 0);
            f.if_(has_t, |f| {
                for_each(f, rt, leads, |f, _, l| {
                    let ph = sget(f, rt, l, "phone")?;
                    let t = f.call(rt.trim, &[ph])?;
                    let d = f.call(rt.digits, &[t])?;
                    let dl = f.vark(0)?;
                    let has_d = f.gek(d, 0);
                    f.if_(has_d, |f| {
                        let n = slen(f, d);
                        f.set(dl, n);
                        Ok(())
                    })?;
                    let dlv = f.get(dl);
                    let ok = f.gtk(dlv, 0);
                    f.if_(ok, |f| {
                        let c = s_lit(f, rt, "84")?;
                        let le = f.call(rt.e164, &[t, c])?;
                        let r = f.call(rt.lead_match, &[d, le, tg])?;
                        let hit = f.truthy(r);
                        f.if_(hit, |f| {
                            let idn = key(f, rt, l, "id")?;
                            let lid = f.call(rt.j.read_i64, &[idn])?;
                            let fv = f.get(found);
                            let first = f.eqk(fv, 0);
                            f.if_else(
                                first,
                                |f| {
                                    f.setk(found, 1);
                                    f.set(id, lid);
                                    Ok(())
                                },
                                |f| {
                                    let cur = f.get(id);
                                    let other = f.ne(cur, lid);
                                    f.if_(other, |f| {
                                        f.setk(multi, 1);
                                        Ok(())
                                    })
                                },
                            )
                        })
                    })
                })
            })?;
            lit(f, rt, ",\"resolvedLeadId\":")?;
            let fv = f.get(found);
            let mv = f.get(multi);
            let one = f.eqk(fv, 1);
            let single = f.eqk(mv, 0);
            let ok = f.mand(one, single);
            f.if_else(
                ok,
                |f| {
                    let v = f.get(id);
                    oi64(f, rt, v)
                },
                |f| lit(f, rt, "null"),
            )?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]}")?;
        Ok(f.c(0))
    })?;

    let fb_ts_att = op(
        m,
        "op_fb_timestamp_attachments",
        "FB normalize_iso_timestamp + detect_attachment_type",
    );
    m.define(fb_ts_att, |f| {
        let inp = input(f, rt)?;
        let arr = key(f, rt, inp, "attachments")?;
        lit(f, rt, "{\"attachments\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            let id = keyp(f, rt, e, "id")?;
            lit(f, rt, "{\"id\":")?;
            onode(f, rt, id)?;
            let mt = keyp(f, rt, e, "mime_type")?;
            lit(f, rt, ",\"mimeType\":")?;
            onode(f, rt, mt)?;
            let d = f.call(hx.fb_detect, &[e])?;
            lit(f, rt, ",\"detectedType\":")?;
            ostr(f, rt, d)?;
            lit(f, rt, "}")
        })?;
        let arr = key(f, rt, inp, "timestamps")?;
        lit(f, rt, "],\"timestamps\":[")?;
        for_each(f, rt, arr, |f, i, e| {
            comma(f, rt, i)?;
            lit(f, rt, "{\"input\":")?;
            onode(f, rt, e)?;
            let s = str_of(f, rt, e)?;
            let r = f.call(rt.fb_ts, &[s])?;
            lit(f, rt, ",\"normalized\":")?;
            ostr(f, rt, r)?;
            lit(f, rt, "}")
        })?;
        let empty = s_lit(f, rt, "")?;
        let r = f.call(rt.fb_ts, &[empty])?;
        lit(f, rt, "],\"emptyTimestamp\":")?;
        ostr(f, rt, r)?;
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;

    let fb_customer = op(
        m,
        "op_fb_customer",
        "find_customer_participant / find_customer_from_messages",
    );
    m.define(fb_customer, |f| {
        let inp = input(f, rt)?;
        let page = sget(f, rt, inp, "pageId")?;
        for (name, pre) in [
            ("participantsValid", "{\"foundFromParticipants\":"),
            ("participantsPageOnly", ",\"foundPageOnly\":"),
        ] {
            let arr = key(f, rt, inp, name)?;
            lit(f, rt, pre)?;
            let p = f.call(hx.fb_participant, &[arr, page])?;
            onode(f, rt, p)?;
        }
        for (name, pre) in [
            ("messagesFallback", ",\"foundFromMessages\":"),
            ("messagesEmpty", ",\"foundEmptyMessages\":"),
        ] {
            let arr = key(f, rt, inp, name)?;
            lit(f, rt, pre)?;
            let r = f.call(hx.fb_from_messages, &[arr, page])?;
            let some = f.gek(r, 0);
            f.if_else(
                some,
                |f| {
                    lit(f, rt, "[")?;
                    ostr(f, rt, r)?;
                    lit(f, rt, ",")?;
                    let nm = f.ld64k(ST, W_AUX);
                    onode(f, rt, nm)?;
                    lit(f, rt, "]")
                },
                |f| lit(f, rt, "null"),
            )?;
        }
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;

    Ok(vec![
        ("phone_digits", phone_digits),
        ("e164", e164),
        ("jid", jid),
        ("zalo_target", zalo_target),
        ("mime_reaction", mime_reaction),
        ("channel_parse", channel_parse),
        ("channel_filter", channel_filter),
        ("wa_timestamp", wa_timestamp),
        ("resolve_lead", resolve_lead),
        ("fb_timestamp_attachments", fb_ts_att),
        ("fb_customer", fb_customer),
    ])
}

// ---------------------------------------------------------------------------------------------
// Message normalizers (WhatsApp, Zalo).
// ---------------------------------------------------------------------------------------------

/// `ST` word: the request document (`S`), kept while a nested JSON string is parsed.
pub const W_REQ: i64 = 6;
/// `ST` word: the Zalo `text_content` (`S` or -1) used for mention display text.
pub const W_TXT: i64 = 7;
/// `ST` word: the Zalo `content` node that mentions may fall back to (-1 when none).
pub const W_CM: i64 = 8;

/// Shared value helpers for the normalizers.
#[derive(Debug, Clone, Copy)]
struct Vx {
    /// `(S|-1) -> S`: `-1` becomes the empty string.
    or_empty: Fid,
    /// `(v) -> S`: decimal text of a non-negative integer.
    u64_str: Fid,
    /// `(idx) -> v`: zca `deserialize_string_or_number_u64` (0 on failure).
    q_u64: Fid,
    /// `(idx) -> 1/0`: an array with at least one element.
    non_empty_arr: Fid,
    /// `(v|-1) -> 0`: writes a number or `null`.
    onum: Fid,
}

fn define_values(m: &mut Module, rt: &Rt) -> R<Vx> {
    let vx = Vx {
        or_empty: m.declare("or_empty", 1, "(S|-1) -> S"),
        u64_str: m.declare("u64_str", 1, "(v) -> S"),
        q_u64: m.declare("q_u64", 1, "(idx) -> v; zca string_or_number_u64"),
        non_empty_arr: m.declare("non_empty_arr", 1, "(idx) -> 1/0"),
        onum: m.declare("onum", 1, "(v|-1) -> 0; number or null"),
    };
    m.define(vx.or_empty, |f| {
        let s = crate::rt::arg(f, 0);
        let none = f.ltk(s, 0);
        f.if_(none, |f| {
            let e = s_lit(f, rt, "")?;
            f.ret(e);
            Ok(())
        })?;
        Ok(s)
    })?;
    m.define(vx.u64_str, |f| {
        let v = crate::rt::arg(f, 0);
        let st = crate::rt::sb_open(f)?;
        let one = f.c(1);
        f.call(rt.sb_num, &[v, one])?;
        Ok(crate::rt::sb_close(f, st))
    })?;
    m.define(vx.q_u64, |f| {
        let idx = crate::rt::arg(f, 0);
        let k = kind(f, rt, idx)?;
        let is_n = f.eqk(k, 4);
        f.if_(is_n, |f| {
            let z = f.c(0);
            let v = f.call(rt.val_u64, &[idx, z])?;
            let bad = f.ltk(v, 0);
            f.ret_if(bad, 0)?;
            f.ret(v);
            Ok(())
        })?;
        let is_s = f.eqk(k, 5);
        f.if_(is_s, |f| {
            let s = str_of(f, rt, idx)?;
            // A string that does not unescape (lone surrogate): serde refuses the whole
            // `TQuote`, so the request fails with -100 (already set by `str_of`).
            let bad = f.ltk(s, 0);
            f.if_(bad, |f| {
                let c = f.c(ERR_INVALID_REQUEST);
                f.call(rt.err, &[c])?;
                f.retk(0);
                Ok(())
            })?;
            let l = slen(f, s);
            let empty = f.eqk(l, 0);
            f.ret_if(empty, 0)?;
            let z = f.c(0);
            let b = crate::rt::at(f, s, z);
            let minus = f.eqk(b, i64::from(b'-'));
            f.ret_if(minus, 0)?;
            let v = f.call(rt.parse_i64, &[s])?;
            let ok = f.ld64k(ST, crate::rt::W_OK);
            let bad = f.eqk(ok, 0);
            f.ret_if(bad, 0)?;
            f.ret(v);
            Ok(())
        })?;
        Ok(f.c(0))
    })?;
    m.define(vx.non_empty_arr, |f| {
        let idx = crate::rt::arg(f, 0);
        let neg = f.ltk(idx, 0);
        f.ret_if(neg, 0)?;
        let k = kind(f, rt, idx)?;
        let not_arr = f.nek(k, 6);
        f.ret_if(not_arr, 0)?;
        let n = f.call(rt.j.size, &[idx])?;
        let some = f.gtk(n, 0);
        f.ret_if(some, 1)?;
        Ok(f.c(0))
    })?;
    m.define(vx.onum, |f| {
        let v = crate::rt::arg(f, 0);
        let neg = f.ltk(v, 0);
        f.if_else(neg, |f| lit(f, rt, "null"), |f| oi64(f, rt, v))?;
        Ok(f.c(0))
    })?;
    Ok(vx)
}

/// True unless `n` is an object node (`n < 0` counts as missing).
fn not_object(f: &mut Fb<'_>, rt: &Rt, n: V) -> R<M> {
    let r = f.vark(1)?;
    let some = f.gek(n, 0);
    f.if_(some, |f| {
        let k = kind(f, rt, n)?;
        let obj = f.eqk(k, 7);
        f.if_(obj, |f| {
            f.setk(r, 0);
            Ok(())
        })
    })?;
    let v = f.get(r);
    Ok(f.truthy(v))
}

/// `str_of(first_present(obj, names))`: serde `get(..).or_else(..).and_then(as_str)`.
fn fstr(f: &mut Fb<'_>, rt: &Rt, obj: V, names: &[&str]) -> R<V> {
    let n = first_present(f, rt, obj, names)?;
    str_of(f, rt, n)
}

/// `-1` when the string is missing or blank after trimming, else the string itself.
fn non_blank(f: &mut Fb<'_>, rt: &Rt, s: V) -> R<V> {
    let r = f.var(s)?;
    let some = f.gek(s, 0);
    f.if_(some, |f| {
        let t = f.call(rt.trim, &[s])?;
        let l = slen(f, t);
        let blank = f.eqk(l, 0);
        f.if_(blank, |f| {
            f.setk(r, -1);
            Ok(())
        })
    })?;
    Ok(f.get(r))
}

/// Writes `"name":` (with a leading comma unless `first`).
fn field(f: &mut Fb<'_>, rt: &Rt, name: &str, first: bool) -> R<()> {
    let sep = if first { "" } else { "," };
    lit(f, rt, &format!("{sep}\"{name}\":"))
}

/// Writes the fields shared by both channels' `NormalizedMessage` envelopes.
struct Head {
    channel: &'static str,
    is_self: V,
    thread: V,
    group: V,
    msg_id: V,
    cli_id: V,
    occurred: V,
}

fn write_head(f: &mut Fb<'_>, rt: &Rt, h: &Head) -> R<()> {
    let z = f.c(0);
    field(f, rt, "channel", true)?;
    lit(f, rt, &format!("\"{}\"", h.channel))?;
    let pk = key(f, rt, z, "providerAccountKey")?;
    field(f, rt, "providerAccountKey", false)?;
    onode(f, rt, pk)?;
    let dn = key(f, rt, z, "accountDisplayName")?;
    field(f, rt, "accountDisplayName", false)?;
    onode(f, rt, dn)?;
    let me = f.truthy(h.is_self);
    field(f, rt, "senderIsParticipant", false)?;
    f.if_else(me, |f| lit(f, rt, "false"), |f| lit(f, rt, "true"))?;
    field(f, rt, "direction", false)?;
    f.if_else(
        me,
        |f| lit(f, rt, "\"outbound\""),
        |f| lit(f, rt, "\"inbound\""),
    )?;
    field(f, rt, "status", false)?;
    f.if_else(
        me,
        |f| lit(f, rt, "\"sent\""),
        |f| lit(f, rt, "\"received\""),
    )?;
    field(f, rt, "externalThreadId", false)?;
    ostr(f, rt, h.thread)?;
    let g = f.truthy(h.group);
    field(f, rt, "conversationKind", false)?;
    f.if_else(g, |f| lit(f, rt, "\"group\""), |f| lit(f, rt, "\"direct\""))?;
    field(f, rt, "providerMessageId", false)?;
    ostr(f, rt, h.msg_id)?;
    field(f, rt, "providerClientMessageId", false)?;
    ostr(f, rt, h.cli_id)?;
    field(f, rt, "providerTimestamp", false)?;
    ostr(f, rt, h.occurred)?;
    let now = f.call(rt.now_iso, &[])?;
    field(f, rt, "ingestedAt", false)?;
    ostr(f, rt, now)
}

/// Writes `{"identityNamespace":ns,"externalId":id,"displayName":name,..}`; `name_node` (a node,
/// passed through) wins over `name_s` (a string) when it is `>= 0`.
fn write_identity(
    f: &mut Fb<'_>,
    rt: &Rt,
    ns: &str,
    id: V,
    name_node: Option<V>,
    name_s: Option<V>,
) -> R<()> {
    lit(
        f,
        rt,
        &format!("{{\"identityNamespace\":\"{ns}\",\"externalId\":"),
    )?;
    ostr(f, rt, id)?;
    lit(f, rt, ",\"displayName\":")?;
    match (name_node, name_s) {
        (Some(n), _) => onode(f, rt, n)?,
        (None, Some(s)) => ostr(f, rt, s)?,
        (None, None) => lit(f, rt, "null")?,
    }
    lit(f, rt, ",\"avatarUrl\":null,\"leadId\":null}")
}

/// `None` (`-1`) for an empty string, else the string (`(!s.is_empty()).then_some(s)`).
fn non_empty(f: &mut Fb<'_>, s: V) -> R<V> {
    let r = f.var(s)?;
    let some = f.gek(s, 0);
    f.if_(some, |f| {
        let l = slen(f, s);
        let e = f.eqk(l, 0);
        f.if_(e, |f| {
            f.setk(r, -1);
            Ok(())
        })
    })?;
    Ok(f.get(r))
}

/// Root members shared by the Zalo and WhatsApp requests.
fn need_account(f: &mut Fb<'_>, rt: &Rt, hx: &Hx, root: V) -> R<()> {
    need_all(
        f,
        rt,
        hx,
        root,
        &[
            ("providerAccountKey", ty::STR),
            ("accountDisplayName", ty::STR | ty::OPT),
        ],
    )
}

fn define_whatsapp(m: &mut Module, rt: &Rt, hx: &Hx, vx: &Vx) -> R<Fid> {
    use ty::{ABSENT, ARR, BOOL, NUM, OBJ, OPT, STR};
    let wa_chk = m.declare(
        "wa_check",
        1,
        "(message) -> 0; -100 on a wrong-typed RawWhatsAppMessage member",
    );
    m.define(wa_chk, |f| {
        let msg = crate::rt::arg(f, 0);
        need_all(
            f,
            rt,
            hx,
            msg,
            &[
                ("id", STR),
                ("chat_jid", STR),
                ("is_from_me", BOOL),
                ("sender_jid", STR | OPT),
                ("sender_name", STR | OPT),
                ("text", STR | OPT),
                ("timestamp", STR | OPT),
                ("attachments", ARR | ABSENT),
                ("quote", OBJ | OPT),
                ("mentions", ARR | ABSENT),
            ],
        )?;
        // serde_json refuses a lone surrogate escape in any of these `String`s (the whole
        // message fails to deserialize); several are copied to the output verbatim, so check
        // them up front instead of emitting JSON a Rust reader would reject.
        need_utf8(
            f,
            rt,
            hx,
            msg,
            &[
                "id",
                "chat_jid",
                "sender_jid",
                "sender_name",
                "text",
                "timestamp",
            ],
        )?;
        let atts = key(f, rt, msg, "attachments")?;
        for_each(f, rt, atts, |f, _, a| {
            let mk = f.c(OBJ);
            f.call(hx.chk, &[a, mk])?;
            let ak = kind(f, rt, a)?;
            let is_obj = f.eqk(ak, 7);
            f.if_(is_obj, |f| {
                need_all(
                    f,
                    rt,
                    hx,
                    a,
                    &[
                        ("media_type", STR),
                        ("mime_type", STR | OPT),
                        ("file_name", STR | OPT),
                        ("size_bytes", NUM | OPT),
                        ("url", STR | OPT),
                        ("thumbnail_url", STR | OPT),
                        ("direct_path", STR | OPT),
                        ("media_key", STR | OPT),
                        ("file_sha256", STR | OPT),
                        ("file_enc_sha256", STR | OPT),
                        ("width", NUM | OPT),
                        ("height", NUM | OPT),
                    ],
                )?;
                need_utf8(
                    f,
                    rt,
                    hx,
                    a,
                    &[
                        "media_type",
                        "mime_type",
                        "file_name",
                        "url",
                        "thumbnail_url",
                        "direct_path",
                        "media_key",
                        "file_sha256",
                        "file_enc_sha256",
                    ],
                )
            })
        })?;
        let men = key(f, rt, msg, "mentions")?;
        need_each(f, rt, hx, men, STR)?;
        for_each(f, rt, men, |f, _, e| {
            f.call(hx.utf8, &[e])?;
            Ok(())
        })?;
        let q = key(f, rt, msg, "quote")?;
        let has_q = f.gek(q, 0);
        f.if_(has_q, |f| {
            need_all(
                f,
                rt,
                hx,
                q,
                &[
                    ("stanza_id", STR),
                    ("participant_jid", STR),
                    ("text", STR | OPT),
                    ("media_type", STR | OPT),
                    ("timestamp", STR | OPT),
                ],
            )?;
            need_utf8(
                f,
                rt,
                hx,
                q,
                &[
                    "stanza_id",
                    "participant_jid",
                    "text",
                    "media_type",
                    "timestamp",
                ],
            )
        })?;
        Ok(f.c(0))
    })?;

    let wa_att = m.declare(
        "wa_attachments",
        1,
        "(attachments) -> 0; NormalizedAttachment list",
    );
    m.define(wa_att, |f| {
        let arr = crate::rt::arg(f, 0);
        lit(f, rt, "[")?;
        for_each(f, rt, arr, |f, i, a| {
            comma(f, rt, i)?;
            let mt = sget(f, rt, a, "media_type")?;
            let mt = f.call(vx.or_empty, &[mt])?;
            lit(f, rt, "{\"providerAttachmentId\":null,\"mediaType\":")?;
            ostr(f, rt, mt)?;
            lit(f, rt, ",\"mimeType\":")?;
            let mime = sget(f, rt, a, "mime_type")?;
            let has = f.gek(mime, 0);
            f.if_else(
                has,
                |f| ostr(f, rt, mime),
                |f| {
                    let table: [(&[&str], &str); 4] = [
                        (&["image", "photo"], "image/jpeg"),
                        (&["video"], "video/mp4"),
                        (&["audio", "voice", "ptt"], "audio/ogg"),
                        (&["sticker"], "image/webp"),
                    ];
                    let out = f.vark(-1)?;
                    for (keys, v) in table {
                        for k in keys {
                            let hit = eq_lit(f, rt, mt, k)?;
                            f.if_(hit, |f| {
                                let s = s_lit(f, rt, v)?;
                                f.set(out, s);
                                Ok(())
                            })?;
                        }
                    }
                    let o = f.get(out);
                    let none = f.ltk(o, 0);
                    f.if_else(
                        none,
                        |f| lit(f, rt, "\"application/octet-stream\""),
                        |f| ostr(f, rt, o),
                    )
                },
            )?;
            for (src, dst) in [
                ("file_name", "fileName"),
                ("size_bytes", "sizeBytes"),
                ("url", "remoteUrl"),
                ("thumbnail_url", "thumbnailUrl"),
            ] {
                let n = key(f, rt, a, src)?;
                field(f, rt, dst, false)?;
                onode(f, rt, n)?;
            }
            lit(f, rt, ",\"metadataJson\":{")?;
            for (j, name) in [
                "direct_path",
                "media_key",
                "file_sha256",
                "file_enc_sha256",
                "width",
                "height",
            ]
            .into_iter()
            .enumerate()
            {
                let n = key(f, rt, a, name)?;
                field(f, rt, name, j == 0)?;
                onode(f, rt, n)?;
            }
            lit(f, rt, "}}")
        })?;
        lit(f, rt, "]")?;
        Ok(f.c(0))
    })?;

    let wa_kind = m.declare(
        "wa_content_type",
        1,
        "(attachments) -> 0; writes detect_content_type",
    );
    m.define(wa_kind, |f| {
        let arr = crate::rt::arg(f, 0);
        let first = f.call(vx.non_empty_arr, &[arr])?;
        let none = f.eqk(first, 0);
        f.if_(none, |f| {
            lit(f, rt, "\"text\"")?;
            f.retk(0);
            Ok(())
        })?;
        let a = f.addk(arr, 1);
        let mt = sget(f, rt, a, "media_type")?;
        let mt = f.call(vx.or_empty, &[mt])?;
        let low = f.call(rt.lower, &[mt])?;
        let table: [(&[&str], &str); 4] = [
            (&["image", "photo"], "image"),
            (&["video"], "video"),
            (&["audio", "voice", "ptt"], "audio"),
            (&["sticker"], "sticker"),
        ];
        for (keys, v) in table {
            for k in keys {
                let hit = eq_lit(f, rt, low, k)?;
                f.if_(hit, |f| {
                    lit(f, rt, &format!("\"{v}\""))?;
                    f.retk(0);
                    Ok(())
                })?;
            }
        }
        lit(f, rt, "\"file\"")?;
        Ok(f.c(0))
    })?;

    let wa = op(
        m,
        "op_normalize_whatsapp",
        "WhatsAppNormalizer::normalize_message",
    );
    m.define(wa, |f| {
        let z = f.c(0);
        let msg = key(f, rt, z, "message")?;
        let not_obj = not_object(f, rt, msg)?;
        f.if_(not_obj, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        need_account(f, rt, hx, z)?;
        f.call(wa_chk, &[msg])?;
        let e = f.ld64k(ST, W_ERR);
        let failed = f.nek(e, 0);
        f.ret_if(failed, 0)?;
        let ts = sget(f, rt, msg, "timestamp")?;
        let occurred = f.call(rt.wa_ts, &[ts])?;
        let chat = sget(f, rt, msg, "chat_jid")?;
        let chat = f.call(vx.or_empty, &[chat])?;
        let grp_m = crate::rt::ends_lit(f, rt, chat, "@g.us")?;
        let grp = mval(f, grp_m)?;
        let from_me_n = key(f, rt, msg, "is_from_me")?;
        let fk = kind(f, rt, from_me_n)?;
        let from_me_m = f.eqk(fk, 3);
        let from_me = mval(f, from_me_m)?;
        let name_n = key(f, rt, msg, "sender_name")?;
        let thread = f.vark(-1)?;
        let title = f.vark(-1)?;
        f.if_else(
            grp_m,
            |f| {
                let t = f.call(rt.trim, &[chat])?;
                f.set(thread, t);
                Ok(())
            },
            |f| {
                let peer = f.var(chat)?;
                let p = f.call(rt.jid_to_phone, &[chat])?;
                let has = f.gek(p, 0);
                f.if_else(
                    has,
                    |f| {
                        f.set(peer, p);
                        Ok(())
                    },
                    |f| {
                        let t = f.call(rt.trim, &[chat])?;
                        f.set(peer, t);
                        Ok(())
                    },
                )?;
                let pv = f.get(peer);
                let c84 = s_lit(f, rt, "84")?;
                let e = f.call(rt.e164, &[pv, c84])?;
                let np = f.var(pv)?;
                let ok = f.gek(e, 0);
                f.if_(ok, |f| {
                    f.set(np, e);
                    Ok(())
                })?;
                let npv = f.get(np);
                let j = f.call(rt.phone_to_jid, &[npv])?;
                f.set(thread, j);
                let nm = str_of(f, rt, name_n)?;
                let has_nm = f.gek(nm, 0);
                f.if_else(
                    has_nm,
                    |f| {
                        f.set(title, nm);
                        Ok(())
                    },
                    |f| {
                        let plus = s_lit(f, rt, "+")?;
                        let t = f.call(rt.cat, &[plus, npv])?;
                        f.set(title, t);
                        Ok(())
                    },
                )
            },
        )?;
        let id = sget(f, rt, msg, "id")?;
        let id = f.call(vx.or_empty, &[id])?;
        let id = non_empty(f, id)?;
        let thread_v = f.get(thread);
        let none = f.c(-1);
        lit(f, rt, "{")?;
        write_head(
            f,
            rt,
            &Head {
                channel: "whatsapp",
                is_self: from_me,
                thread: thread_v,
                group: grp,
                msg_id: id,
                cli_id: none,
                occurred,
            },
        )?;
        field(f, rt, "conversationTitle", false)?;
        let tv = f.get(title);
        ostr(f, rt, tv)?;
        // Participant.
        field(f, rt, "participant", false)?;
        let sender = f.vark(-1)?;
        let not_me = f.eqk(from_me, 0);
        f.if_(not_me, |f| {
            let sj = sget(f, rt, msg, "sender_jid")?;
            let has = f.gek(sj, 0);
            f.if_(has, |f| {
                let g = crate::rt::ends_lit(f, rt, sj, "@g.us")?;
                let ng = f.not(g);
                f.if_(ng, |f| {
                    f.set(sender, sj);
                    Ok(())
                })
            })?;
            let cur = f.get(sender);
            let missing = f.ltk(cur, 0);
            let direct = f.not(grp_m);
            let fallback = f.mand(missing, direct);
            f.if_(fallback, |f| {
                f.set(sender, chat);
                Ok(())
            })
        })?;
        let sv = f.get(sender);
        let has_sender = f.gek(sv, 0);
        f.if_else(
            has_sender,
            |f| {
                let ext = f.var(sv)?;
                let p = f.call(rt.jid_to_phone, &[sv])?;
                let has_p = f.gek(p, 0);
                f.if_else(
                    has_p,
                    |f| {
                        f.set(ext, p);
                        Ok(())
                    },
                    |f| {
                        let c84 = s_lit(f, rt, "84")?;
                        let e = f.call(rt.e164, &[sv, c84])?;
                        let ok = f.gek(e, 0);
                        f.if_(ok, |f| {
                            f.set(ext, e);
                            Ok(())
                        })
                    },
                )?;
                let ev = f.get(ext);
                write_identity(f, rt, "phone", ev, Some(name_n), None)
            },
            |f| lit(f, rt, "null"),
        )?;
        let atts = key(f, rt, msg, "attachments")?;
        field(f, rt, "contentType", false)?;
        f.call(wa_kind, &[atts])?;
        let text_n = key(f, rt, msg, "text")?;
        field(f, rt, "textContent", false)?;
        onode(f, rt, text_n)?;
        field(f, rt, "content", false)?;
        lit(f, rt, "{\"text\":")?;
        let tk = kind(f, rt, text_n)?;
        let is_s = f.eqk(tk, 5);
        f.if_else(is_s, |f| onode(f, rt, text_n), |f| lit(f, rt, "\"\""))?;
        lit(f, rt, "}")?;
        field(f, rt, "attachments", false)?;
        f.call(wa_att, &[atts])?;
        field(f, rt, "reply", false)?;
        let q = key(f, rt, msg, "quote")?;
        let has_q = f.gek(q, 0);
        f.if_else(
            has_q,
            |f| {
                let sid = key(f, rt, q, "stanza_id")?;
                lit(f, rt, "{\"providerMessageId\":")?;
                onode(f, rt, sid)?;
                lit(
                    f,
                    rt,
                    ",\"providerClientMessageId\":\"\",\"senderExternalId\":",
                )?;
                let pj = key(f, rt, q, "participant_jid")?;
                onode(f, rt, pj)?;
                let qts = sget(f, rt, q, "timestamp")?;
                let qo = f.call(rt.wa_ts, &[qts])?;
                lit(f, rt, ",\"occurredAt\":")?;
                ostr(f, rt, qo)?;
                let qt = key(f, rt, q, "text")?;
                lit(f, rt, ",\"textContent\":")?;
                onode(f, rt, qt)?;
                let qm = key(f, rt, q, "media_type")?;
                let has_m = f.gek(qm, 0);
                lit(f, rt, ",\"contentType\":")?;
                f.if_else(has_m, |f| onode(f, rt, qm), |f| lit(f, rt, "\"text\""))?;
                lit(f, rt, ",\"rawQuote\":")?;
                onode(f, rt, q)?;
                lit(f, rt, "}")
            },
            |f| lit(f, rt, "null"),
        )?;
        field(f, rt, "mentions", false)?;
        lit(f, rt, "[]")?;
        let raw = key(f, rt, msg, "raw_json")?;
        field(f, rt, "rawPayload", false)?;
        onode(f, rt, raw)?;
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;
    Ok(wa)
}

/// Zalo `content_parts`: writes `contentType`, `textContent`, `content` and `attachments`.
/// `eff` is the effective content node in the current document; `orig` the original
/// `content` node (request document) or `-1` when it was a JSON string held in `orig_s`.
fn define_zalo_parts(m: &mut Module, rt: &Rt, vx: &Vx) -> R<Fid> {
    let parts = m.declare(
        "zalo_parts",
        4,
        "(eff, orig|-1, orig_s|-1, msg_type S) -> 0",
    );
    m.define(parts, |f| {
        let eff = crate::rt::arg(f, 0);
        let orig = crate::rt::arg(f, 1);
        let orig_s = crate::rt::arg(f, 2);
        let mt = crate::rt::arg(f, 3);
        let z = f.c(0);
        f.st64k(ST, W_TXT, z);
        let m1 = f.c(-1);
        f.st64k(ST, W_TXT, m1);
        f.st64k(ST, W_CM, m1);
        let rich = f.vark(0)?;
        for t in ["chat.photo", "chat.video.msg", "chat.voice", "share.file", "chat.sticker"] {
            let hit = eq_lit(f, rt, mt, t)?;
            f.if_(hit, |f| {
                f.setk(rich, 1);
                Ok(())
            })?;
        }
        let ek = kind(f, rt, eff)?;
        let is_s = f.eqk(ek, 5);
        let rv = f.get(rich);
        let plain = f.eqk(rv, 0);
        let text_path = f.mand(is_s, plain);
        f.if_(text_path, |f| {
            let t = str_of(f, rt, eff)?;
            f.st64k(ST, W_TXT, t);
            field(f, rt, "contentType", false)?;
            lit(f, rt, "\"text\"")?;
            field(f, rt, "textContent", false)?;
            onode(f, rt, eff)?;
            field(f, rt, "content", false)?;
            lit(f, rt, "{\"text\":")?;
            onode(f, rt, eff)?;
            lit(f, rt, "}")?;
            field(f, rt, "attachments", false)?;
            lit(f, rt, "[]")?;
            f.retk(0);
            Ok(())
        })?;
        f.st64k(ST, W_CM, orig);
        let web = eq_lit(f, rt, mt, "webchat")?;
        let act = sget(f, rt, eff, "action")?;
        let rtf = eq_lit(f, rt, act, "rtf")?;
        let fmt = f.mand(web, rtf);
        let ct = f.vark(-1)?;
        let table = [
            ("chat.photo", "image"),
            ("chat.video.msg", "video"),
            ("chat.voice", "audio"),
            ("share.file", "file"),
            ("chat.sticker", "sticker"),
            ("chat.link", "link"),
        ];
        for (k, v) in table {
            let hit = eq_lit(f, rt, mt, k)?;
            f.if_(hit, |f| {
                let s = s_lit(f, rt, v)?;
                f.set(ct, s);
                Ok(())
            })?;
        }
        f.if_(fmt, |f| {
            let s = s_lit(f, rt, "text")?;
            f.set(ct, s);
            Ok(())
        })?;
        let cv = f.get(ct);
        let none = f.ltk(cv, 0);
        f.if_(none, |f| {
            let s = s_lit(f, rt, "unsupported")?;
            f.set(ct, s);
            Ok(())
        })?;
        let cv = f.get(ct);
        field(f, rt, "contentType", false)?;
        ostr(f, rt, cv)?;
        let txt = f.vark(-1)?;
        f.if_else(
            fmt,
            |f| {
                let t = sget(f, rt, eff, "title")?;
                let t = non_blank(f, rt, t)?;
                f.set(txt, t);
                Ok(())
            },
            |f| {
                let t = fstr(f, rt, eff, &["caption", "description", "title", "text", "message", "subTitle"])?;
                let t = non_blank(f, rt, t)?;
                f.set(txt, t);
                Ok(())
            },
        )?;
        let tv = f.get(txt);
        f.st64k(ST, W_TXT, tv);
        field(f, rt, "textContent", false)?;
        ostr(f, rt, tv)?;
        field(f, rt, "content", false)?;
        let parsed = f.ltk(orig, 0);
        f.if_else(parsed, |f| ostr(f, rt, orig_s), |f| onode(f, rt, orig))?;
        field(f, rt, "attachments", false)?;
        lit(f, rt, "[")?;
        // One attachment at most: (media, mime, url keys, thumb keys, name keys, size?, required).
        let att = |f: &mut Fb<'_>,
                   media: &str,
                   mime: &str,
                   urls: &[&str],
                   thumbs: &[&str],
                   names: &[&str],
                   sized: bool,
                   need: u8|
         -> R<()> {
            let url = if urls.is_empty() { f.c(-1) } else { fstr(f, rt, eff, urls)? };
            let thumb = if thumbs.is_empty() { f.c(-1) } else { fstr(f, rt, eff, thumbs)? };
            let name = if names.is_empty() { f.c(-1) } else { fstr(f, rt, eff, names)? };
            let size = if sized {
                let n = first_present(f, rt, eff, &["fileSize", "size"])?;
                let zz = f.c(0);
                f.call(rt.val_u64, &[n, zz])?
            } else {
                f.c(-1)
            };
            // need: 0 = always, 1 = url|thumb, 2 = url, 3 = url|name.
            let u = f.gek(url, 0);
            let go = match need {
                0 => f.gek(z, 0),
                1 => {
                    let t = f.gek(thumb, 0);
                    f.mor(u, t)
                }
                2 => u,
                _ => {
                    let n = f.gek(name, 0);
                    f.mor(u, n)
                }
            };
            f.if_(go, |f| {
                lit(f, rt, &format!("{{\"providerAttachmentId\":null,\"mediaType\":\"{media}\",\"mimeType\":\"{mime}\",\"fileName\":"))?;
                ostr(f, rt, name)?;
                lit(f, rt, ",\"sizeBytes\":")?;
                f.call(vx.onum, &[size])?;
                lit(f, rt, ",\"remoteUrl\":")?;
                ostr(f, rt, url)?;
                lit(f, rt, ",\"thumbnailUrl\":")?;
                ostr(f, rt, thumb)?;
                lit(f, rt, ",\"metadataJson\":")?;
                onode(f, rt, eff)?;
                lit(f, rt, "}")
            })
        };
        let is = |f: &mut Fb<'_>, v: &str| -> R<M> { eq_lit(f, rt, cv, v) };
        let h = is(f, "image")?;
        f.if_(h, |f| att(f, "image", "image/jpeg", &["url", "href", "hdUrl"], &["thumbUrl", "thumb_url"], &[], false, 1))?;
        let h = is(f, "video")?;
        f.if_(h, |f| {
            att(f, "video", "video/mp4", &["href", "url"], &["thumbUrl"], &["file_name", "fileName", "title"], true, 1)
        })?;
        let h = is(f, "audio")?;
        f.if_(h, |f| att(f, "audio", "audio/aac", &["href", "url"], &[], &[], false, 2))?;
        let h = is(f, "file")?;
        f.if_(h, |f| {
            att(f, "file", "application/octet-stream", &["href", "url"], &[], &["title", "file_name", "fileName"], true, 3)
        })?;
        let h = is(f, "sticker")?;
        f.if_(h, |f| {
            let url = fstr(
                f,
                rt,
                eff,
                &[
                    "url", "spriteUrl", "sprite_url", "stickerSpriteUrl", "sticker_sprite_url", "staticUrl",
                    "static_url", "webpUrl", "webp_url", "stickerWebpUrl", "sticker_webp_url", "webUrl",
                    "web_url", "stickerUrl", "sticker_url", "thumbUrl", "thumb_url", "thumbnailUrl",
                    "thumbnail_url", "previewUrl", "preview_url", "src", "href", "path",
                ],
            )?;
            let idn = first_present(f, rt, eff, &["id", "stickerId", "sticker_id"])?;
            let pid = f.vark(-1)?;
            let zz = f.c(0);
            let u = f.call(rt.val_u64, &[idn, zz])?;
            let has_u = f.gek(u, 0);
            f.if_else(
                has_u,
                |f| {
                    let s = f.call(vx.u64_str, &[u])?;
                    f.set(pid, s);
                    Ok(())
                },
                |f| {
                    let s = str_of(f, rt, idn)?;
                    f.set(pid, s);
                    Ok(())
                },
            )?;
            lit(f, rt, "{\"providerAttachmentId\":")?;
            let pv = f.get(pid);
            ostr(f, rt, pv)?;
            lit(f, rt, ",\"mediaType\":\"sticker\",\"mimeType\":\"image/webp\",\"fileName\":null,\"sizeBytes\":null,\"remoteUrl\":")?;
            ostr(f, rt, url)?;
            lit(f, rt, ",\"thumbnailUrl\":null,\"metadataJson\":")?;
            onode(f, rt, eff)?;
            lit(f, rt, "}")
        })?;
        lit(f, rt, "]")?;
        Ok(f.c(0))
    })?;
    Ok(parts)
}

fn define_zalo(m: &mut Module, rt: &Rt, hx: &Hx, vx: &Vx) -> R<Fid> {
    let parts = define_zalo_parts(m, rt, vx)?;

    let items = m.declare(
        "zalo_mention_items",
        1,
        "(arr) -> 0; writes NormalizedMention list items",
    );
    m.define(items, |f| {
        let arr = crate::rt::arg(f, 0);
        let text = f.ld64k(ST, W_TXT);
        let n = f.vark(0)?;
        for_each(f, rt, arr, |f, _, o| {
            let k = kind(f, rt, o)?;
            let is_obj = f.eqk(k, 7);
            f.if_(is_obj, |f| {
                let nv = f.get(n);
                comma(f, rt, nv)?;
                f.inc(n, 1);
                let un = first_present(
                    f,
                    rt,
                    o,
                    &[
                        "target_uid",
                        "uid",
                        "targetUid",
                        "userId",
                        "target_external_id",
                    ],
                )?;
                let uid = f.call(rt.val_str, &[un])?;
                let num = |f: &mut Fb<'_>, names: &[&str]| -> R<V> {
                    let pn = first_present(f, rt, o, names)?;
                    let one = f.c(1);
                    let v = f.call(rt.val_u64, &[pn, one])?;
                    let r = f.var(v)?;
                    let neg = f.ltk(v, 0);
                    f.if_(neg, |f| {
                        f.setk(r, 0);
                        Ok(())
                    })?;
                    Ok(f.get(r))
                };
                let pos = num(f, &["utf16_offset", "offset", "pos", "start_utf16"])?;
                let len = num(f, &["utf16_len", "len", "length_utf16"])?;
                let disp = f.vark(-1)?;
                let d = fstr(f, rt, o, &["mention_text", "display_text", "text"])?;
                f.set(disp, d);
                let missing = f.ltk(d, 0);
                f.if_(missing, |f| {
                    let sl = f.call(rt.utf16_slice, &[text, pos, len])?;
                    let e = f.call(vx.or_empty, &[sl])?;
                    f.set(disp, e);
                    Ok(())
                })?;
                let all = f.vark(0)?;
                for l in ["-1", "all"] {
                    let hit = eq_lit(f, rt, uid, l)?;
                    f.if_(hit, |f| {
                        f.setk(all, 1);
                        Ok(())
                    })?;
                }
                let tn = key(f, rt, o, "type")?;
                let one = f.c(1);
                let tv = f.call(rt.val_u64, &[tn, one])?;
                let t1 = f.eqk(tv, 1);
                f.if_(t1, |f| {
                    f.setk(all, 1);
                    Ok(())
                })?;
                let ia = key(f, rt, o, "is_all")?;
                let iak = kind(f, rt, ia)?;
                let tru = f.eqk(iak, 3);
                f.if_(tru, |f| {
                    f.setk(all, 1);
                    Ok(())
                })?;
                lit(f, rt, "{\"identityId\":null,\"externalId\":")?;
                let av = f.get(all);
                let am = f.truthy(av);
                f.if_else(am, |f| lit(f, rt, "\"all\""), |f| ostr(f, rt, uid))?;
                lit(f, rt, ",\"displayText\":")?;
                let dv = f.get(disp);
                ostr(f, rt, dv)?;
                lit(f, rt, ",\"startUtf16\":")?;
                oi64(f, rt, pos)?;
                lit(f, rt, ",\"lengthUtf16\":")?;
                oi64(f, rt, len)?;
                lit(f, rt, "}")
            })
        })?;
        Ok(f.c(0))
    })?;

    // Mentions, written last: a `propertyExt.ext` JSON string replaces the parsed document.
    let mentions = m.declare(
        "zalo_mentions",
        2,
        "(data, is_group) -> 0; extract_zalo_mentions",
    );
    m.define(mentions, |f| {
        let data = crate::rt::arg(f, 0);
        let grp = crate::rt::arg(f, 1);
        let cm = f.ld64k(ST, W_CM);
        lit(f, rt, "[")?;
        let g = f.truthy(grp);
        f.if_(g, |f| {
            let a = key(f, rt, data, "mentions")?;
            let ok = f.call(vx.non_empty_arr, &[a])?;
            let ok = f.truthy(ok);
            f.if_(ok, |f| {
                f.call(items, &[a])?;
                lit(f, rt, "]")?;
                f.retk(0);
                Ok(())
            })
        })?;
        let a = key(f, rt, cm, "mentions")?;
        let ok = f.call(vx.non_empty_arr, &[a])?;
        let ok = f.truthy(ok);
        f.if_(ok, |f| {
            f.call(items, &[a])?;
            lit(f, rt, "]")?;
            f.retk(0);
            Ok(())
        })?;
        let pe = keyp(f, rt, data, "propertyExt")?;
        let ext = f.var(pe)?;
        let e0 = key(f, rt, pe, "ext")?;
        f.set(ext, e0);
        let none = f.ltk(e0, 0);
        f.if_(none, |f| {
            let p = first_present(f, rt, cm, &["propertyExt", "property_ext"])?;
            let e1 = key(f, rt, p, "ext")?;
            f.set(ext, e1);
            Ok(())
        })?;
        let ev = f.get(ext);
        let ek = kind(f, rt, ev)?;
        let has = f.gek(ev, 0);
        let is_s = f.eqk(ek, 5);
        let parse = f.mand(has, is_s);
        let arr = f.var(e0)?;
        f.setk(arr, -1);
        f.if_else(
            parse,
            |f| {
                let s = str_of(f, rt, ev)?;
                let ok = f.call(rt.load_s, &[s])?;
                let ok = f.truthy(ok);
                f.if_(ok, |f| {
                    let r = f.c(0);
                    let a = key(f, rt, r, "mentions")?;
                    f.set(arr, a);
                    Ok(())
                })
            },
            |f| {
                let a = key(f, rt, ev, "mentions")?;
                f.set(arr, a);
                Ok(())
            },
        )?;
        let av = f.get(arr);
        f.call(items, &[av])?;
        lit(f, rt, "]")?;
        Ok(f.c(0))
    })?;

    let zalo = op(
        m,
        "op_normalize_zalo",
        "zalo::normalizer::normalize_message",
    );
    m.define(zalo, |f| {
        let z = f.c(0);
        let data = key(f, rt, z, "data")?;
        let bad = not_object(f, rt, data)?;
        f.if_(bad, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        {
            use ty::{NUM, OBJ, OPT, STR};
            need_account(f, rt, hx, z)?;
            need_all(
                f,
                rt,
                hx,
                z,
                &[("selfUid", STR | OPT), ("threadType", NUM | OPT)],
            )?;
            need_all(
                f,
                rt,
                hx,
                data,
                &[
                    ("msgId", STR),
                    ("cliMsgId", STR),
                    ("msgType", STR),
                    ("uidFrom", STR),
                    ("idTo", STR),
                    ("dName", STR),
                    ("ts", STR),
                    ("quote", OBJ | OPT),
                ],
            )?;
            let e = f.ld64k(ST, W_ERR);
            let failed = f.nek(e, 0);
            f.ret_if(failed, 0)?;
        }
        let tt = key(f, rt, z, "threadType")?;
        let one = f.c(1);
        let ttv = f.call(rt.val_u64, &[tt, one])?;
        let grp_m = f.eqk(ttv, 1);
        let grp = mval(f, grp_m)?;
        let self_uid = sget(f, rt, z, "selfUid")?;
        let self_uid = f.call(vx.or_empty, &[self_uid])?;
        let g = |f: &mut Fb<'_>, name: &str| -> R<V> {
            let s = sget(f, rt, data, name)?;
            f.call(vx.or_empty, &[s])
        };
        let uid_from = g(f, "uidFrom")?;
        let id_to = g(f, "idTo")?;
        let d_name = g(f, "dName")?;
        let msg_id = g(f, "msgId")?;
        let cli_id = g(f, "cliMsgId")?;
        let mt = g(f, "msgType")?;
        let ts = g(f, "ts")?;
        let zero = eq_lit(f, rt, uid_from, "0")?;
        let su_l = slen(f, self_uid);
        let su_set = f.gtk(su_l, 0);
        let same = f.call(rt.eq, &[uid_from, self_uid])?;
        let same = f.truthy(same);
        let mine = f.mand(su_set, same);
        let is_self_m = f.mor(zero, mine);
        let is_self = mval(f, is_self_m)?;
        let thread = f.var(id_to)?;
        let user_peer = f.not(is_self_m);
        let not_grp = f.not(grp_m);
        let peer = f.mand(user_peer, not_grp);
        f.if_(peer, |f| {
            f.set(thread, uid_from);
            Ok(())
        })?;
        let occurred = f.call(rt.zalo_ts, &[ts])?;
        let msg_id = non_empty(f, msg_id)?;
        let cli_id = non_empty(f, cli_id)?;
        let tv = f.get(thread);
        lit(f, rt, "{")?;
        write_head(
            f,
            rt,
            &Head {
                channel: "zalo",
                is_self,
                thread: tv,
                group: grp,
                msg_id,
                cli_id,
                occurred,
            },
        )?;
        field(f, rt, "conversationTitle", false)?;
        lit(f, rt, "null")?;
        field(f, rt, "participant", false)?;
        f.if_else(
            grp_m,
            |f| {
                f.if_else(
                    is_self_m,
                    |f| lit(f, rt, "null"),
                    |f| {
                        let dn = non_empty(f, d_name)?;
                        write_identity(f, rt, "zalo_uid", uid_from, None, Some(dn))
                    },
                )
            },
            |f| {
                let disp = f.vark(-1)?;
                let not_self = f.not(is_self_m);
                f.if_(not_self, |f| {
                    let d = f.call(rt.trim, &[d_name])?;
                    let dl = slen(f, d);
                    let some = f.gtk(dl, 0);
                    f.if_(some, |f| {
                        f.set(disp, d);
                        let acc = sget(f, rt, z, "accountDisplayName")?;
                        let has = f.gek(acc, 0);
                        f.if_(has, |f| {
                            let at = f.call(rt.trim, &[acc])?;
                            let e = f.call(rt.eq_ci, &[at, d])?;
                            let e = f.truthy(e);
                            f.if_(e, |f| {
                                f.setk(disp, -1);
                                Ok(())
                            })
                        })
                    })
                })?;
                let dv = f.get(disp);
                write_identity(f, rt, "zalo_uid", tv, None, Some(dv))
            },
        )?;
        // Reply (`TQuote` as zca deserializes and re-serializes it).
        field(f, rt, "reply", false)?;
        let q = key(f, rt, data, "quote")?;
        let qk = kind(f, rt, q)?;
        let is_q = f.eqk(qk, 7);
        f.if_else(
            is_q,
            |f| {
                let num = |f: &mut Fb<'_>, name: &str| -> R<V> {
                    let n = key(f, rt, q, name)?;
                    f.call(vx.q_u64, &[n])
                };
                let gid = num(f, "globalMsgId")?;
                let cli = num(f, "cliMsgId")?;
                let cty = num(f, "cliMsgType")?;
                let qts = num(f, "ts")?;
                let own = key(f, rt, q, "ownerId")?;
                let own = f.call(rt.scalar_str, &[own])?;
                let own = f.call(vx.or_empty, &[own])?;
                let msg = sget(f, rt, q, "msg")?;
                let msg = f.call(vx.or_empty, &[msg])?;
                lit(f, rt, "{\"providerMessageId\":")?;
                let s = f.call(vx.u64_str, &[gid])?;
                ostr(f, rt, s)?;
                lit(f, rt, ",\"providerClientMessageId\":")?;
                let s = f.call(vx.u64_str, &[cli])?;
                ostr(f, rt, s)?;
                lit(f, rt, ",\"senderExternalId\":")?;
                ostr(f, rt, own)?;
                lit(f, rt, ",\"occurredAt\":")?;
                let s = f.call(vx.u64_str, &[qts])?;
                let o = f.call(rt.zalo_ts, &[s])?;
                ostr(f, rt, o)?;
                lit(f, rt, ",\"textContent\":")?;
                ostr(f, rt, msg)?;
                lit(f, rt, ",\"contentType\":")?;
                let c32 = f.andk(cty, 0xffff_ffff);
                let s = f.call(vx.u64_str, &[c32])?;
                ostr(f, rt, s)?;
                lit(f, rt, "}")
            },
            |f| lit(f, rt, "null"),
        )?;
        // Content: a JSON-object string is parsed as its own document.
        let content = keyp(f, rt, data, "content")?;
        let ck = kind(f, rt, content)?;
        let cs = f.vark(-1)?;
        let is_s = f.eqk(ck, 5);
        f.if_(is_s, |f| {
            let s = str_of(f, rt, content)?;
            let t = f.call(rt.trim, &[s])?;
            let brace = starts_lit(f, rt, t, "{")?;
            f.if_(brace, |f| {
                f.set(cs, s);
                Ok(())
            })
        })?;
        let csv = f.get(cs);
        let nested = f.gek(csv, 0);
        let done = f.vark(0)?;
        f.if_(nested, |f| {
            let len = f.rlen(crate::gen::JSRC);
            let zz = f.c(0);
            let req = f.call(rt.src_s, &[zz, len])?;
            f.st64k(ST, W_REQ, req);
            let ok = f.call(rt.load_s, &[csv])?;
            let ok = f.truthy(ok);
            f.if_(ok, |f| {
                let root = f.c(0);
                let m1 = f.c(-1);
                f.call(parts, &[root, m1, csv, mt])?;
                f.setk(done, 1);
                Ok(())
            })?;
            let back = f.ld64k(ST, W_REQ);
            let ok = f.call(rt.load_s, &[back])?;
            let lost = f.eqk(ok, 0);
            f.if_(lost, |f| {
                let c = f.c(ERR_INVALID_REQUEST);
                f.call(rt.err, &[c])?;
                f.retk(0);
                Ok(())
            })
        })?;
        let dv = f.get(done);
        let plain = f.eqk(dv, 0);
        f.if_(plain, |f| {
            let m1 = f.c(-1);
            f.call(parts, &[content, content, m1, mt])?;
            Ok(())
        })?;
        field(f, rt, "mentions", false)?;
        f.call(mentions, &[data, grp])?;
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;
    Ok(zalo)
}

/// Visits the first `n` elements of the array node `arr` (`n` at most its size).
fn for_prefix(
    f: &mut Fb<'_>,
    rt: &Rt,
    arr: V,
    n: V,
    body: impl FnOnce(&mut Fb<'_>, V) -> R<()>,
) -> R<()> {
    let cur = f.vark(-1)?;
    let z = f.c(0);
    f.for_range(z, n, |f, i, _| {
        let iv = f.get(i);
        let first = f.eqk(iv, 0);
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
        body(f, e)
    })
}

/// Runs `body` and then frees every string it bump-allocated (its results must not escape).
fn scratch(f: &mut Fb<'_>, body: impl FnOnce(&mut Fb<'_>) -> R<()>) -> R<()> {
    let mark = f.ld64k(ST, W_BUMP);
    body(f)?;
    f.st64k(ST, W_BUMP, mark);
    Ok(())
}

/// Most messages (all threads together) one Messenger plan accepts.
pub const FB_MAX_MESSAGES: i64 = 1_000;
/// Most `knownMessages` pairs one Messenger plan accepts.
pub const FB_MAX_KNOWN: i64 = 1_000;

/// Messenger member checks (serde of the Graph structs in `facebook::client`); returns the
/// `(thread) -> 0` checker.
fn define_messenger_checks(m: &mut Module, rt: &Rt, hx: &Hx) -> R<Fid> {
    use ty::{ABSENT, ARR, NUM, OBJ, OPT, STR};
    let part = m.declare(
        "fb_check_participant",
        1,
        "(node) -> 0; FacebookParticipantNode",
    );
    let att = m.declare(
        "fb_check_attachment",
        1,
        "(node) -> 0; FacebookAttachmentNode",
    );
    let msg = m.declare("fb_check_message", 1, "(node) -> 0; FacebookMessageNode");
    let thread = m.declare(
        "fb_check_thread",
        1,
        "(node) -> 0; FacebookConversationThread",
    );
    // Checks `node` is an object, then its members (skipped when it is not an object).
    let object = |f: &mut Fb<'_>, node: V, fields: &[(&str, i64)]| -> R<()> {
        let mk = f.c(OBJ);
        f.call(hx.chk, &[node, mk])?;
        let k = kind(f, rt, node)?;
        let is_obj = f.eqk(k, 7);
        f.if_(is_obj, |f| need_all(f, rt, hx, node, fields))
    };
    // `Option<Container>` member `name` whose `data` is a `#[serde(default)] Vec`; `each` is
    // called for every element.
    let container = |f: &mut Fb<'_>, node: V, name: &str, each: Fid| -> R<()> {
        need(f, rt, hx, node, name, OBJ | OPT)?;
        let c = key(f, rt, node, name)?;
        let has = f.gek(c, 0);
        f.if_(has, |f| {
            need(f, rt, hx, c, "data", ARR | ABSENT)?;
            let d = key(f, rt, c, "data")?;
            for_each(f, rt, d, |f, _, e| {
                f.call(each, &[e])?;
                Ok(())
            })
        })
    };
    m.define(part, |f| {
        let n = crate::rt::arg(f, 0);
        object(
            f,
            n,
            &[("id", STR), ("name", STR | OPT), ("email", STR | OPT)],
        )?;
        Ok(f.c(0))
    })?;
    m.define(att, |f| {
        let n = crate::rt::arg(f, 0);
        object(
            f,
            n,
            &[
                ("id", STR | OPT),
                ("mime_type", STR | OPT),
                ("name", STR | OPT),
                ("size", NUM | OPT),
                ("file_url", STR | OPT),
                ("image_data", OBJ | OPT),
                ("video_data", OBJ | OPT),
            ],
        )?;
        for (name, extra) in [
            ("image_data", ["max_width", "max_height"]),
            ("video_data", ["length", "length"]),
        ] {
            let d = key(f, rt, n, name)?;
            let has = f.gek(d, 0);
            f.if_(has, |f| {
                need_all(
                    f,
                    rt,
                    hx,
                    d,
                    &[
                        ("url", STR | OPT),
                        ("preview_url", STR | OPT),
                        (extra[0], NUM | OPT),
                        (extra[1], NUM | OPT),
                    ],
                )
            })?;
        }
        Ok(f.c(0))
    })?;
    m.define(msg, |f| {
        let n = crate::rt::arg(f, 0);
        object(
            f,
            n,
            &[
                ("id", STR),
                ("created_time", STR),
                ("from", OBJ | OPT),
                ("message", STR | OPT),
            ],
        )?;
        let from = key(f, rt, n, "from")?;
        let has = f.gek(from, 0);
        f.if_(has, |f| {
            f.call(part, &[from])?;
            Ok(())
        })?;
        container(f, n, "to", part)?;
        container(f, n, "attachments", att)?;
        Ok(f.c(0))
    })?;
    m.define(thread, |f| {
        let n = crate::rt::arg(f, 0);
        object(f, n, &[("id", STR), ("updated_time", STR)])?;
        let k = kind(f, rt, n)?;
        let is_obj = f.eqk(k, 7);
        f.if_(is_obj, |f| {
            container(f, n, "participants", part)?;
            container(f, n, "messages", msg)
        })?;
        Ok(f.c(0))
    })?;
    Ok(thread)
}

/// Facebook Messenger: the pure half of `ingest_conversations_batch`. The caller runs the
/// database upserts; this plans them (customer, conversation, messages, attachments, counters).
fn define_messenger(m: &mut Module, rt: &Rt, hx: &Hx) -> R<Fid> {
    let known = m.declare(
        "fb_known",
        2,
        "(thread S, msg S) -> 1/0; already stored by the caller",
    );
    m.define(known, |f| {
        let tid = crate::rt::arg(f, 0);
        let mid = crate::rt::arg(f, 1);
        let z = f.c(0);
        let arr = key(f, rt, z, "knownMessages")?;
        for_each(f, rt, arr, |f, _, pair| {
            let mark = f.ld64k(ST, W_BUMP);
            let a = f.addk(pair, 1);
            let pk = kind(f, rt, pair)?;
            let is_arr = f.eqk(pk, 6);
            f.if_(is_arr, |f| {
                let n = f.call(rt.j.size, &[pair])?;
                let two = f.eqk(n, 2);
                f.if_(two, |f| {
                    let t = str_of(f, rt, a)?;
                    let b = f.call(rt.j.next, &[a])?;
                    let mm = str_of(f, rt, b)?;
                    let et = f.call(rt.eq, &[t, tid])?;
                    let em = f.call(rt.eq, &[mm, mid])?;
                    let et = f.truthy(et);
                    let em = f.truthy(em);
                    let both = f.mand(et, em);
                    f.ret_if(both, 1)
                })
            })?;
            f.st64k(ST, W_BUMP, mark);
            Ok(())
        })?;
        Ok(f.c(0))
    })?;

    let checks = define_messenger_checks(m, rt, hx)?;

    let plan = op(
        m,
        "op_normalize_messenger",
        "FacebookMessengerNormalizer::ingest_conversations_batch (pure part)",
    );
    m.define(plan, |f| {
        let z = f.c(0);
        let page = sget(f, rt, z, "pageId")?;
        let threads = key(f, rt, z, "threads")?;
        let page_ok = f.gek(page, 0);
        let tk = kind(f, rt, threads)?;
        let arr_ok = f.eqk(tk, 6);
        let ok = f.mand(page_ok, arr_ok);
        let bad = f.not(ok);
        f.if_(bad, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        // The duplicate checks compare pairs, so the batch is capped to keep a call short.
        let total = f.vark(0)?;
        for_each(f, rt, threads, |f, _, th| {
            let msgs = key(f, rt, th, "messages")?;
            let mdata = key(f, rt, msgs, "data")?;
            let mk = kind(f, rt, mdata)?;
            let is_arr = f.eqk(mk, 6);
            f.if_(is_arr, |f| {
                let n = f.call(rt.j.size, &[mdata])?;
                let cur = f.get(total);
                let sum = f.add(cur, n);
                f.set(total, sum);
                Ok(())
            })
        })?;
        let known_arr = key(f, rt, z, "knownMessages")?;
        let kn = f.vark(0)?;
        let kk = kind(f, rt, known_arr)?;
        let k_arr = f.eqk(kk, 6);
        f.if_(k_arr, |f| {
            let n = f.call(rt.j.size, &[known_arr])?;
            f.set(kn, n);
            Ok(())
        })?;
        let tv = f.get(total);
        let kv = f.get(kn);
        let big_m = f.gtk(tv, FB_MAX_MESSAGES);
        let big_k = f.gtk(kv, FB_MAX_KNOWN);
        let big = f.mor(big_m, big_k);
        f.if_(big, |f| {
            let c = f.c(ERR_INVALID_REQUEST);
            f.call(rt.err, &[c])?;
            f.retk(0);
            Ok(())
        })?;
        need(f, rt, hx, z, "knownMessages", ty::ARR | ty::ABSENT)?;
        for_each(f, rt, threads, |f, _, th| {
            f.call(checks, &[th])?;
            Ok(())
        })?;
        let e = f.ld64k(ST, W_ERR);
        let failed = f.nek(e, 0);
        f.ret_if(failed, 0)?;
        let synced = f.vark(0)?;
        let inserted = f.vark(0)?;
        let fresh = f.vark(0)?;
        let skipped = f.vark(0)?;
        lit(f, rt, "{\"channel\":\"messenger\",\"threads\":[")?;
        for_each(f, rt, threads, |f, _, th| {
            let parts = key(f, rt, th, "participants")?;
            let pdata = key(f, rt, parts, "data")?;
            let msgs = key(f, rt, th, "messages")?;
            let mdata = key(f, rt, msgs, "data")?;
            let psid = f.vark(-1)?;
            let pname = f.vark(-1)?;
            let c = f.call(hx.fb_participant, &[pdata, page])?;
            let has_c = f.gek(c, 0);
            f.if_else(
                has_c,
                |f| {
                    let id = sget(f, rt, c, "id")?;
                    let t = f.call(rt.trim, &[id])?;
                    f.set(psid, t);
                    let nm = sget(f, rt, c, "name")?;
                    f.set(pname, nm);
                    Ok(())
                },
                |f| {
                    let r = f.call(hx.fb_from_messages, &[mdata, page])?;
                    f.set(psid, r);
                    let some = f.gek(r, 0);
                    f.if_(some, |f| {
                        let nn = f.ld64k(ST, W_AUX);
                        let nm = str_of(f, rt, nn)?;
                        f.set(pname, nm);
                        Ok(())
                    })
                },
            )?;
            let pv = f.get(psid);
            let tid = sget(f, rt, th, "id")?;
            let tid = {
                let r = f.var(tid)?;
                let none = f.ltk(tid, 0);
                f.if_(none, |f| {
                    let e = s_lit(f, rt, "")?;
                    f.set(r, e);
                    Ok(())
                })?;
                f.get(r)
            };
            let none = f.ltk(pv, 0);
            f.if_(none, |f| {
                f.inc(skipped, 1);
                Ok(())
            })?;
            let some = f.gek(pv, 0);
            f.if_(some, |f| {
                let sv = f.get(synced);
                comma(f, rt, sv)?;
                f.inc(synced, 1);
                let nm = f.get(pname);
                let no_name = f.ltk(nm, 0);
                f.if_(no_name, |f| {
                    let pre = s_lit(f, rt, "Facebook User ")?;
                    let full = f.call(rt.cat, &[pre, pv])?;
                    f.set(pname, full);
                    Ok(())
                })?;
                let nm = f.get(pname);
                lit(f, rt, "{\"externalThreadId\":")?;
                ostr(f, rt, tid)?;
                lit(f, rt, ",\"conversationKind\":\"direct\",\"title\":")?;
                ostr(f, rt, nm)?;
                lit(
                    f,
                    rt,
                    ",\"customer\":{\"identityNamespace\":\"psid\",\"externalId\":",
                )?;
                ostr(f, rt, pv)?;
                lit(f, rt, ",\"displayName\":")?;
                ostr(f, rt, nm)?;
                let ut = sget(f, rt, th, "updated_time")?;
                let ut = {
                    let r = f.var(ut)?;
                    let none = f.ltk(ut, 0);
                    f.if_(none, |f| {
                        let e = s_lit(f, rt, "")?;
                        f.set(r, e);
                        Ok(())
                    })?;
                    f.get(r)
                };
                let lm = f.call(rt.fb_ts, &[ut])?;
                lit(f, rt, "},\"lastMessageAt\":")?;
                ostr(f, rt, lm)?;
                lit(f, rt, ",\"messages\":[")?;
                for_each(f, rt, mdata, |f, i, msg| {
                    comma(f, rt, i)?;
                    f.inc(inserted, 1);
                    let mid = sget(f, rt, msg, "id")?;
                    let mid = {
                        let r = f.var(mid)?;
                        let none = f.ltk(mid, 0);
                        f.if_(none, |f| {
                            let e = s_lit(f, rt, "")?;
                            f.set(r, e);
                            Ok(())
                        })?;
                        f.get(r)
                    };
                    // New unless the caller already stores it or an earlier node in this
                    // thread carries the same id (the original's SELECT-before-INSERT).
                    let new = f.vark(1)?;
                    let k = f.call(known, &[tid, mid])?;
                    let k = f.truthy(k);
                    f.if_(k, |f| {
                        f.setk(new, 0);
                        Ok(())
                    })?;
                    for_prefix(f, rt, mdata, i, |f, other| {
                        scratch(f, |f| {
                            let oid = sget(f, rt, other, "id")?;
                            let has = f.gek(oid, 0);
                            f.if_(has, |f| {
                                let e = f.call(rt.eq, &[oid, mid])?;
                                let e = f.truthy(e);
                                f.if_(e, |f| {
                                    f.setk(new, 0);
                                    Ok(())
                                })
                            })
                        })
                    })?;
                    let nv = f.get(new);
                    let is_new = f.truthy(nv);
                    f.if_(is_new, |f| {
                        f.inc(fresh, 1);
                        Ok(())
                    })?;
                    let from = key(f, rt, msg, "from")?;
                    let fid = sget(f, rt, from, "id")?;
                    let out = f.vark(0)?;
                    let has_f = f.gek(fid, 0);
                    f.if_(has_f, |f| {
                        let e = f.call(rt.eq, &[fid, page])?;
                        f.set(out, e);
                        Ok(())
                    })?;
                    let ov = f.get(out);
                    let om = f.truthy(ov);
                    lit(f, rt, "{\"providerMessageId\":")?;
                    ostr(f, rt, mid)?;
                    lit(f, rt, ",\"isNew\":")?;
                    f.if_else(is_new, |f| lit(f, rt, "true"), |f| lit(f, rt, "false"))?;
                    lit(f, rt, ",\"direction\":")?;
                    f.if_else(
                        om,
                        |f| lit(f, rt, "\"outbound\""),
                        |f| lit(f, rt, "\"inbound\""),
                    )?;
                    lit(f, rt, ",\"senderIsCustomer\":")?;
                    f.if_else(om, |f| lit(f, rt, "false"), |f| lit(f, rt, "true"))?;
                    lit(f, rt, ",\"status\":")?;
                    f.if_else(
                        om,
                        |f| lit(f, rt, "\"sent\""),
                        |f| lit(f, rt, "\"received\""),
                    )?;
                    let atts = key(f, rt, msg, "attachments")?;
                    let adata = key(f, rt, atts, "data")?;
                    lit(f, rt, ",\"contentType\":")?;
                    let ak = kind(f, rt, adata)?;
                    let is_arr = f.eqk(ak, 6);
                    let cnt = f.vark(0)?;
                    f.if_(is_arr, |f| {
                        let n = f.call(rt.j.size, &[adata])?;
                        f.set(cnt, n);
                        Ok(())
                    })?;
                    let cv = f.get(cnt);
                    let any = f.gtk(cv, 0);
                    f.if_else(
                        any,
                        |f| {
                            let a0 = f.addk(adata, 1);
                            let d = f.call(hx.fb_detect, &[a0])?;
                            ostr(f, rt, d)
                        },
                        |f| lit(f, rt, "\"text\""),
                    )?;
                    let txt = sget(f, rt, msg, "message")?;
                    lit(f, rt, ",\"textContent\":")?;
                    let has_t = f.gek(txt, 0);
                    f.if_else(has_t, |f| ostr(f, rt, txt), |f| lit(f, rt, "\"\""))?;
                    let ct = sget(f, rt, msg, "created_time")?;
                    let ct = {
                        let r = f.var(ct)?;
                        let none = f.ltk(ct, 0);
                        f.if_(none, |f| {
                            let e = s_lit(f, rt, "")?;
                            f.set(r, e);
                            Ok(())
                        })?;
                        f.get(r)
                    };
                    let ts = f.call(rt.fb_ts, &[ct])?;
                    lit(f, rt, ",\"providerTimestamp\":")?;
                    ostr(f, rt, ts)?;
                    lit(f, rt, ",\"attachments\":[")?;
                    let na = f.vark(0)?;
                    for_each(f, rt, adata, |f, _, a| {
                        let img = key(f, rt, a, "image_data")?;
                        let vid = key(f, rt, a, "video_data")?;
                        let url = f.vark(-1)?;
                        for (node, name) in
                            [(None, "file_url"), (Some(img), "url"), (Some(vid), "url")]
                        {
                            let cur = f.get(url);
                            let missing = f.ltk(cur, 0);
                            f.if_(missing, |f| {
                                let src = node.unwrap_or(a);
                                let s = sget(f, rt, src, name)?;
                                f.set(url, s);
                                Ok(())
                            })?;
                        }
                        let thumb = f.vark(-1)?;
                        for node in [img, vid] {
                            let cur = f.get(thumb);
                            let missing = f.ltk(cur, 0);
                            f.if_(missing, |f| {
                                let s = sget(f, rt, node, "preview_url")?;
                                f.set(thumb, s);
                                Ok(())
                            })?;
                        }
                        let uv = f.get(url);
                        let has_u = f.gek(uv, 0);
                        f.if_(has_u, |f| {
                            let nv = f.get(na);
                            comma(f, rt, nv)?;
                            f.inc(na, 1);
                            let d = f.call(hx.fb_detect, &[a])?;
                            lit(f, rt, "{\"providerAttachmentId\":")?;
                            let id = keyp(f, rt, a, "id")?;
                            onode(f, rt, id)?;
                            lit(f, rt, ",\"attachmentType\":")?;
                            ostr(f, rt, d)?;
                            for (src, dst) in [
                                ("name", "fileName"),
                                ("mime_type", "mimeType"),
                                ("size", "sizeBytes"),
                            ] {
                                let n = keyp(f, rt, a, src)?;
                                field(f, rt, dst, false)?;
                                onode(f, rt, n)?;
                            }
                            lit(f, rt, ",\"remoteUrl\":")?;
                            ostr(f, rt, uv)?;
                            lit(f, rt, ",\"thumbnailUrl\":")?;
                            let tv = f.get(thumb);
                            ostr(f, rt, tv)?;
                            lit(f, rt, ",\"metadataJson\":")?;
                            onode(f, rt, a)?;
                            lit(f, rt, "}")
                        })
                    })?;
                    lit(f, rt, "],\"rawPayload\":")?;
                    onode(f, rt, msg)?;
                    lit(f, rt, "}")
                })?;
                lit(f, rt, "]}")
            })
        })?;
        lit(f, rt, "],\"skippedThreads\":")?;
        let v = f.get(skipped);
        oi64(f, rt, v)?;
        for (name, var) in [
            ("conversationsSynced", synced),
            ("messagesInserted", inserted),
            ("newMessagesCount", fresh),
        ] {
            field(f, rt, name, false)?;
            let v = f.get(var);
            oi64(f, rt, v)?;
        }
        let now = f.call(rt.now_iso, &[])?;
        field(f, rt, "ingestedAt", false)?;
        ostr(f, rt, now)?;
        lit(f, rt, "}")?;
        Ok(f.c(0))
    })?;
    Ok(plan)
}

/// Declares an exported entry point that dispatches on the root string member `field`.
pub(crate) fn define_entry(
    m: &mut Module,
    rt: &Rt,
    io: Io,
    name: &str,
    sym: Option<&'static str>,
    field: &'static str,
    table: &[(&'static str, Fid)],
) -> R<Fid> {
    let fid = m.declare(
        name,
        0,
        "C entry: (request JSON in IN) -> output length | error code",
    );
    m.define(fid, |f| {
        // Exports must touch the caller's read-only buffer (lease proof).
        let _ = f.rlen(IN);
        let ok = f.call(io.begin, &[])?;
        let started = f.truthy(ok);
        f.if_(started, |f| {
            let z = f.c(0);
            let sel = sget(f, rt, z, field)?;
            let done = f.vark(0)?;
            for (key_name, op_fid) in table {
                let hit = eq_lit(f, rt, sel, key_name)?;
                f.if_(hit, |f| {
                    f.call(*op_fid, &[])?;
                    f.setk(done, 1);
                    Ok(())
                })?;
            }
            let d = f.get(done);
            let missed = f.eqk(d, 0);
            f.if_(missed, |f| {
                let c = f.c(crate::rt::ERR_UNSUPPORTED);
                f.call(rt.err, &[c])?;
                Ok(())
            })
        })?;
        f.call(io.finish, &[])
    })?;
    // `None`: an internal entry (the stdio worker calls it; no C symbol).
    if let Some(sym) = sym {
        m.c_export(CExport {
            fid,
            sym,
            params: "buf_ro(0),buf_mut(1)",
        });
    }
    Ok(fid)
}

/// Builds the whole conversations module.
///
/// # Errors
/// Builder errors.
pub fn module() -> R<Module> {
    let mut m = Module::new();
    let j = crate::gen::base(&mut m);
    let rt = crate::rt::build(&mut m, j)?;
    let io = define_io(&mut m, &rt)?;
    let hx = define_helpers(&mut m, &rt)?;
    let util = define_util_ops(&mut m, &rt, &hx)?;
    define_entry(&mut m, &rt, io, "conv_util", Some(SYM_UTIL), "op", &util)?;
    define_normalize(&mut m, &rt, io, &hx, Some(SYM_NORMALIZE))?;
    Ok(m)
}

/// Shared helpers (`Hx`) for [`define_normalize`].
///
/// # Errors
/// Builder errors.
pub(crate) fn helpers(m: &mut Module, rt: &Rt) -> R<Hx> {
    define_helpers(m, rt)
}

/// The three channel normalizers and their `conv_normalize` entry (dispatch on `channel`).
/// `sym = None` keeps the entry internal (stdio worker).
///
/// # Errors
/// Builder errors.
pub(crate) fn define_normalize(
    m: &mut Module,
    rt: &Rt,
    io: Io,
    hx: &Hx,
    sym: Option<&'static str>,
) -> R<Fid> {
    let vx = define_values(m, rt)?;
    let wa = define_whatsapp(m, rt, hx, &vx)?;
    let zalo = define_zalo(m, rt, hx, &vx)?;
    let messenger = define_messenger(m, rt, hx)?;
    define_entry(
        m,
        rt,
        io,
        "conv_normalize",
        sym,
        "channel",
        &[("whatsapp", wa), ("zalo", zalo), ("messenger", messenger)],
    )
}
