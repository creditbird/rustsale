//! The conversations module, written against [`crate::ir`].

use crate::ir::{Elem, Fid, Module, Region};

/// Caller input buffer (`buf_ro`).
pub const IN: u8 = 0;
/// Caller output buffer (`buf_mut`).
pub const OUT: u8 = 1;
/// `json.src` (imported).
pub const JSRC: u8 = 2;
/// `json.tape` (imported).
pub const JTAPE: u8 = 3;
/// `json.stack` (imported).
pub const JSTACK: u8 = 4;
/// `json.out` (imported).
pub const JOUT: u8 = 5;
/// Module-local state words (output cursor, sticky error, bump pointer, `now`, scratch).
pub const ST: u8 = 6;
/// Words in [`ST`].
pub const ST_WORDS: i64 = 64;

/// Imported `json_tape` functions (local ids).
#[derive(Debug, Clone, Copy)]
pub struct Json {
    /// `json::init()`.
    pub init: Fid,
    /// `json::parse(src_len)`.
    pub parse: Fid,
    /// `json::node_count()`.
    pub node_count: Fid,
    /// `json::node_kind(idx)`.
    pub kind: Fid,
    /// `json::node_off(idx)`.
    pub off: Fid,
    /// `json::node_len(idx)`.
    pub len: Fid,
    /// `json::node_size(idx)`.
    pub size: Fid,
    /// `json::node_next(idx)`.
    pub next: Fid,
    /// `json::obj_find_key(obj, key_off, key_len)`.
    pub find_key: Fid,
    /// `json::arr_get(arr, nth)`.
    pub arr_get: Fid,
    /// `json::read_i64(idx)`.
    pub read_i64: Fid,
    /// `json::unescape_str(idx, dst_off)`.
    pub unescape: Fid,
}

/// Declares the caller buffers, the imported `json_tape` regions and functions.
pub fn base(m: &mut Module) -> Json {
    base_with(m, true)
}

/// [`base`] with a choice for [`IN`]: `leased_in = false` makes it a module-owned buffer (the
/// stdio worker fills it itself instead of receiving a caller `buf_ro`).
pub fn base_with(m: &mut Module, leased_in: bool) -> Json {
    const BUF_MAX: i64 = 1_000_000;
    const J_MAX: i64 = 4_194_304;
    m.region(Region {
        slot: IN,
        lo: 0,
        hi: BUF_MAX,
        elem: Elem::U8,
        import: None,
        leased: leased_in,
    });
    m.region(Region {
        slot: OUT,
        lo: 0,
        hi: BUF_MAX,
        elem: Elem::U8,
        import: None,
        leased: false,
    });
    m.region(Region {
        slot: JSRC,
        lo: 0,
        hi: J_MAX,
        elem: Elem::U8,
        import: Some("json.src"),
        leased: false,
    });
    m.region(Region {
        slot: JTAPE,
        lo: 0,
        hi: J_MAX,
        elem: Elem::I64,
        import: Some("json.tape"),
        leased: false,
    });
    m.region(Region {
        slot: JSTACK,
        lo: 0,
        hi: 256,
        elem: Elem::I64,
        import: Some("json.stack"),
        leased: false,
    });
    m.region(Region {
        slot: JOUT,
        lo: 0,
        hi: J_MAX,
        elem: Elem::U8,
        import: Some("json.out"),
        leased: false,
    });
    m.region(Region {
        slot: ST,
        lo: 0,
        hi: ST_WORDS,
        elem: Elem::I64,
        import: None,
        leased: false,
    });
    Json {
        init: m.import_fn("json::init", 0, &[JSRC, JTAPE, JSTACK, JOUT]),
        parse: m.import_fn("json::parse", 1, &[JSRC, JTAPE, JSTACK]),
        node_count: m.import_fn("json::node_count", 0, &[JTAPE]),
        kind: m.import_fn("json::node_kind", 1, &[JTAPE]),
        off: m.import_fn("json::node_off", 1, &[JTAPE]),
        len: m.import_fn("json::node_len", 1, &[JTAPE]),
        size: m.import_fn("json::node_size", 1, &[JTAPE]),
        next: m.import_fn("json::node_next", 1, &[JTAPE]),
        find_key: m.import_fn("json::obj_find_key", 3, &[JSRC, JTAPE, JOUT]),
        arr_get: m.import_fn("json::arr_get", 2, &[JTAPE]),
        read_i64: m.import_fn("json::read_i64", 1, &[JSRC, JTAPE]),
        unescape: m.import_fn("json::unescape_str", 2, &[JSRC, JTAPE, JOUT]),
    }
}
