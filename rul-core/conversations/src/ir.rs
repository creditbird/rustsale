//! A small structured builder that renders Rul v1.2 `.rls` text.
//!
//! Hand-writing thousands of flat SSA nodes is error-prone, so `conversations.rls` is generated
//! from Rust. The builder only emits ops whose shape is fixed by the Rul ISA card; it does not
//! try to verify programs itself — the Rul verifier does that when the module is linked and
//! compiled (see the `rls_compiles` test).
//!
//! Design rules that keep the output verifiable:
//! * every value is `i64x1` (masks only flow into `If` / `BrIf` / mask ops, bytes are cast);
//! * every `Loop` is emitted by [`Fb::loop_`] with a `loop_bound` proof and the canonical
//!   `Block / Loop / BrIf exit / body / Br 0 / End / End` shape;
//! * region footprints (`func_region_effect`) are derived from the ops each function uses plus
//!   the footprints of everything it calls (fix-point over the call graph).

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;

/// Upper bound of every loop that walks input bytes, nodes or output bytes. Equal to the Rul
/// `loop_bound` ceiling and to `RUSTSALE_BUF_MAX`, so no loop can run longer than the input.
pub const LOOP_MAX: i64 = 1_000_000;

/// Element kind of a region slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Elem {
    /// Bytes.
    U8,
    /// Signed 64-bit words.
    I64,
}

impl Elem {
    fn lane(self) -> &'static str {
        match self {
            Self::U8 => "u8x1",
            Self::I64 => "i64x1",
        }
    }
    fn name(self) -> &'static str {
        match self {
            Self::U8 => "u8",
            Self::I64 => "i64",
        }
    }
}

/// A declared region slot.
#[derive(Debug, Clone)]
pub struct Region {
    /// Local slot number.
    pub slot: u8,
    /// `region_decl` min length.
    pub lo: i64,
    /// `region_decl` max length.
    pub hi: i64,
    /// Element kind.
    pub elem: Elem,
    /// `Some(symbol)` when imported from another module (e.g. `json.src`).
    pub import: Option<&'static str>,
    /// Slot is a caller buffer passed as `buf_ro` (its footprint is `leased`).
    pub leased: bool,
}

/// Function id.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Fid(pub u32);

/// An SSA value (node) inside the function being built.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct V(u32);

/// A boolean mask value (`maskx1`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct M(u32);

/// A local slot (mutable scalar).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Var(u8);

/// A string constant in data segment 0: `(byte offset, byte length)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Cd {
    /// Offset in segment 0.
    pub off: i64,
    /// Length in bytes.
    pub len: i64,
}

/// Handle of an open loop (for `break_if` / `continue_`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lp(usize);

#[derive(Debug, Clone)]
struct ImportFn {
    symbol: &'static str,
    /// Footprint in *local* slots, as declared by the exporter.
    slots: Vec<u8>,
}

#[derive(Debug, Clone)]
struct FuncDecl {
    name: String,
    arity: u8,
    doc: String,
    import: Option<ImportFn>,
    export: Option<&'static str>,
    body: Option<Vec<String>>,
    direct_slots: BTreeSet<u8>,
    calls: BTreeSet<Fid>,
}

/// A `c_export` line.
#[derive(Debug, Clone)]
pub struct CExport {
    /// Function exported.
    pub fid: Fid,
    /// C symbol.
    pub sym: &'static str,
    /// `params=` text, e.g. `buf_ro(0),buf_mut(1)`.
    pub params: &'static str,
}

/// Module under construction.
#[derive(Debug, Default)]
pub struct Module {
    header: Vec<String>,
    regions: Vec<Region>,
    funcs: Vec<FuncDecl>,
    c_exports: Vec<CExport>,
    data: Vec<u8>,
    strings: HashMap<Vec<u8>, Cd>,
    loop_bounds: Vec<i64>,
    cap: String,
    ffis: Vec<FfiDecl>,
    proof_base: usize,
}

/// One `ffi N lib= sym= params= ret=` declaration (RLFF import of a C function).
#[derive(Debug, Clone)]
struct FfiDecl {
    lib: &'static str,
    sym: &'static str,
    params: &'static str,
}

/// Index of a declared FFI function.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Ffi(pub u32);

/// How an `FfiBuf` window is passed to C.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ptr {
    /// `const void*`, needs a lease on a `u8` slot.
    Ro,
    /// NUL-terminated string, needs a lease and a trailing 0 byte inside the window.
    Nul,
    /// Writable pointer, the slot must be owned and not leased.
    Mut,
}

impl Ptr {
    fn name(self) -> &'static str {
        match self {
            Self::Ro => "ptr_ro",
            Self::Nul => "ptr_nul",
            Self::Mut => "ptr_mut",
        }
    }
}

/// Errors from building or rendering a module.
#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum IrError {
    /// A function was declared but never given a body.
    #[error("function {0} has no body")]
    MissingBody(String),
    /// More than 64 locals in one function.
    #[error("function {0} needs more than 64 local slots")]
    TooManyLocals(String),
    /// Unbalanced scopes at the end of a function body.
    #[error("function {0} ends with {1} open scopes")]
    OpenScopes(String, usize),
    /// A loop handle used outside its loop.
    #[error("function {0}: loop handle used outside its loop")]
    StaleLoop(String),
    /// Too many call arguments.
    #[error("function {0}: call with {1} arguments (max 4)")]
    Arity(String, usize),
    /// Unknown function id.
    #[error("unknown function id {0}")]
    UnknownFid(u32),
    /// A name in a list of operations (such as the keyed writes of #168) that no operation has.
    #[error("unknown operation {0}")]
    UnknownOp(String),
}

impl Module {
    /// New empty module.
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Sets the module capability ceiling (`cap <text>`, default `NONE`).
    pub fn cap(&mut self, cap: &str) {
        self.cap = cap.to_string();
    }

    /// Reserves `proof 1` (the literal index every `CallArg` carries) so loop bounds start at 2.
    pub fn reserve_proof_one(&mut self) {
        self.proof_base = 1;
    }

    /// Declares a C function (`ffi N lib=\"..\" sym=\"..\" params=.. ret=i64`).
    pub fn ffi(&mut self, lib: &'static str, sym: &'static str, params: &'static str) -> Ffi {
        let id = Ffi(u32::try_from(self.ffis.len()).unwrap_or(u32::MAX));
        self.ffis.push(FfiDecl { lib, sym, params });
        id
    }

    /// Adds a `#` comment line to the file header.
    pub fn header(&mut self, line: &str) {
        self.header.push(line.to_string());
    }

    /// Declares a region slot.
    pub fn region(&mut self, r: Region) {
        self.regions.push(r);
    }

    /// Interns a byte string into data segment 0.
    pub fn cd(&mut self, s: &[u8]) -> Cd {
        if let Some(c) = self.strings.get(s) {
            return *c;
        }
        let c = Cd {
            off: i64::try_from(self.data.len()).unwrap_or(i64::MAX),
            len: i64::try_from(s.len()).unwrap_or(i64::MAX),
        };
        self.data.extend_from_slice(s);
        self.strings.insert(s.to_vec(), c);
        c
    }

    fn loop_proof(&mut self, bound: i64) -> usize {
        if let Some(i) = self.loop_bounds.iter().position(|b| *b == bound) {
            return i + 1 + self.proof_base;
        }
        self.loop_bounds.push(bound);
        self.loop_bounds.len() + self.proof_base
    }

    /// Declares a function imported from a library module.
    pub fn import_fn(&mut self, symbol: &'static str, arity: u8, slots: &[u8]) -> Fid {
        let fid = Fid(u32::try_from(self.funcs.len()).unwrap_or(u32::MAX));
        self.funcs.push(FuncDecl {
            name: symbol.to_string(),
            arity,
            doc: String::new(),
            import: Some(ImportFn {
                symbol,
                slots: slots.to_vec(),
            }),
            export: None,
            body: None,
            direct_slots: BTreeSet::new(),
            calls: BTreeSet::new(),
        });
        fid
    }

    /// Declares a local function (body given later with [`Module::define`]).
    pub fn declare(&mut self, name: &str, arity: u8, doc: &str) -> Fid {
        let fid = Fid(u32::try_from(self.funcs.len()).unwrap_or(u32::MAX));
        self.funcs.push(FuncDecl {
            name: name.to_string(),
            arity,
            doc: doc.to_string(),
            import: None,
            export: None,
            body: None,
            direct_slots: BTreeSet::new(),
            calls: BTreeSet::new(),
        });
        fid
    }

    /// Marks a local function as a linkable module export (`export func <symbol> <fid>`).
    pub fn export_fn(&mut self, fid: Fid, symbol: &'static str) {
        if let Some(f) = self.funcs.get_mut(fid.0 as usize) {
            f.export = Some(symbol);
        }
    }

    /// Adds a `c_export` (C-ABI symbol) for a 0-arity function.
    pub fn c_export(&mut self, e: CExport) {
        self.c_exports.push(e);
    }

    fn arity_of(&self, fid: Fid) -> Result<u8, IrError> {
        self.funcs
            .get(fid.0 as usize)
            .map(|f| f.arity)
            .ok_or(IrError::UnknownFid(fid.0))
    }

    /// Builds the body of a declared function. The closure returns the function result.
    ///
    /// # Errors
    /// [`IrError`] when the body is malformed (open scopes, too many locals, bad calls).
    pub fn define(
        &mut self,
        fid: Fid,
        build: impl FnOnce(&mut Fb<'_>) -> Result<V, IrError>,
    ) -> Result<(), IrError> {
        let (name, arity) = {
            let f = self
                .funcs
                .get(fid.0 as usize)
                .ok_or(IrError::UnknownFid(fid.0))?;
            (f.name.clone(), f.arity)
        };
        let mut fb = Fb {
            m: self,
            fid,
            name: name.clone(),
            lines: Vec::new(),
            next: 0,
            next_local: arity,
            scopes: Vec::new(),
            slots: BTreeSet::new(),
            calls: BTreeSet::new(),
        };
        let head = format!("node $f{}_fn = Func i64x1 a={} b=0", fid.0, fid.0);
        fb.lines.push(head);
        let ret = build(&mut fb)?;
        if !fb.scopes.is_empty() {
            return Err(IrError::OpenScopes(name, fb.scopes.len()));
        }
        let end = format!("node $f{}_end = End i64x1 a={} b=1", fid.0, fb.r(ret));
        fb.lines.push(end);
        let Fb {
            lines,
            slots,
            calls,
            ..
        } = fb;
        if let Some(f) = self.funcs.get_mut(fid.0 as usize) {
            f.body = Some(lines);
            f.direct_slots = slots;
            f.calls = calls;
        }
        Ok(())
    }

    /// Region footprint of every function (direct uses + callees), fix-point.
    fn footprints(&self) -> Vec<BTreeSet<u8>> {
        let mut fp: Vec<BTreeSet<u8>> = self
            .funcs
            .iter()
            .map(|f| match &f.import {
                Some(i) => i.slots.iter().copied().collect(),
                None => f.direct_slots.clone(),
            })
            .collect();
        // Bounded fix-point: each round adds at least one slot or stops; slots <= 64 per fn.
        let rounds = self.funcs.len().saturating_mul(64).saturating_add(1);
        for _ in 0..rounds {
            let mut changed = false;
            for (i, f) in self.funcs.iter().enumerate() {
                let mut add = BTreeSet::new();
                for c in &f.calls {
                    if let Some(s) = fp.get(c.0 as usize) {
                        add.extend(s.iter().copied());
                    }
                }
                if let Some(mine) = fp.get_mut(i) {
                    let before = mine.len();
                    mine.extend(add);
                    changed |= mine.len() != before;
                }
            }
            if !changed {
                break;
            }
        }
        fp
    }

    /// Renders the module as `.rls` text.
    ///
    /// # Errors
    /// [`IrError::MissingBody`] if a local function was declared but not defined.
    pub fn render(&self) -> Result<String, IrError> {
        let mut out = String::new();
        for h in &self.header {
            if h.is_empty() {
                out.push_str("#\n");
            } else {
                let _ = writeln!(out, "# {h}");
            }
        }
        let cap = if self.cap.is_empty() {
            "NONE"
        } else {
            &self.cap
        };
        let _ = write!(out, "cap {cap}\n\n");
        for r in &self.regions {
            if let Some(sym) = r.import {
                let _ = writeln!(out, "import region {sym} {}", r.slot);
            }
        }
        for (i, f) in self.funcs.iter().enumerate() {
            if let Some(imp) = &f.import {
                let _ = writeln!(out, "import func {} {i}", imp.symbol);
            }
        }
        for (i, f) in self.funcs.iter().enumerate() {
            if let Some(sym) = f.export {
                let _ = writeln!(out, "export func {sym} {i}");
            }
        }
        out.push('\n');
        for (i, d) in self.ffis.iter().enumerate() {
            let _ = writeln!(
                out,
                "ffi {i} lib=\"{}\" sym=\"{}\" params={} ret=i64",
                d.lib, d.sym, d.params
            );
        }
        for (k, e) in self.c_exports.iter().enumerate() {
            let _ = writeln!(
                out,
                "c_export {k} func={} sym=\"{}\" params={} ret=i64",
                e.fid.0, e.sym, e.params
            );
        }
        out.push('\n');
        // Node-referenced proofs first (loop bounds), so `proof=<k>` indices stay small and
        // stable; then declarations, which are referenced by target, not by index.
        let mut k = self.proof_base;
        // `CallArg proof=1` (FfiCall args 4..6) refers to the first `proof` line by position, so
        // with `proof_base == 1` the first region declaration goes first (declarations are matched
        // by target, not position; a repeated declaration is rejected by the verifier).
        let skip_regions = usize::from(self.proof_base == 1 && !self.regions.is_empty());
        if skip_regions == 1 {
            if let Some(r) = self.regions.first() {
                let _ = writeln!(
                    out,
                    "proof 1 rule=region_decl target={} lo={} hi={} witness={}:plain",
                    r.slot,
                    r.lo,
                    r.hi,
                    r.elem.name()
                );
            }
        }
        for b in &self.loop_bounds {
            k += 1;
            let _ = writeln!(
                out,
                "proof {k} rule=loop_bound target=0 lo=0 hi={b} witness=0"
            );
        }
        for r in self.regions.iter().skip(skip_regions) {
            k += 1;
            let kind = "plain";
            let _ = writeln!(
                out,
                "proof {k} rule=region_decl target={} lo={} hi={} witness={}:{kind}",
                r.slot,
                r.lo,
                r.hi,
                r.elem.name()
            );
        }
        for (i, f) in self.funcs.iter().enumerate() {
            k += 1;
            let hi = if f.arity == 0 {
                "0".to_string()
            } else {
                vec!["i64"; usize::from(f.arity)].join(",")
            };
            let _ = writeln!(
                out,
                "proof {k} rule=func_sig target={i} lo={} hi={hi} witness=i64",
                f.arity
            );
        }
        let fps = self.footprints();
        for (i, fp) in fps.iter().enumerate() {
            if fp.is_empty() {
                k += 1;
                let _ = writeln!(
                    out,
                    "proof {k} rule=func_region_effect func={i} slot=none pre=owned post=owned"
                );
                continue;
            }
            for s in fp {
                k += 1;
                let st = if self.regions.iter().any(|r| r.slot == *s && r.leased) {
                    "leased"
                } else {
                    "owned"
                };
                let _ = writeln!(
                    out,
                    "proof {k} rule=func_region_effect func={i} slot={s} pre={st} post={st}"
                );
            }
        }
        if !self.data.is_empty() {
            let mut hex = String::with_capacity(self.data.len() * 2);
            for b in &self.data {
                let _ = write!(hex, "{b:02x}");
            }
            let _ = writeln!(out, "data seg 0 hex \"{hex}\"");
        }
        let mut entry = None;
        for (i, f) in self.funcs.iter().enumerate() {
            if f.import.is_some() {
                continue;
            }
            let body = f
                .body
                .as_ref()
                .ok_or_else(|| IrError::MissingBody(f.name.clone()))?;
            out.push('\n');
            let _ = writeln!(out, "# func {i}: {}({}) {}", f.name, f.arity, f.doc);
            for l in body {
                out.push_str(l);
                out.push('\n');
            }
            entry = Some(i);
        }
        if let Some(e) = entry {
            let _ = writeln!(out, "\noutput $f{e}_fn");
        }
        Ok(out)
    }

    /// Number of local functions with bodies.
    #[must_use]
    pub fn local_fn_count(&self) -> usize {
        self.funcs.iter().filter(|f| f.import.is_none()).count()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scope {
    Block,
    Loop,
    If,
}

/// Function body builder.
pub struct Fb<'m> {
    m: &'m mut Module,
    fid: Fid,
    name: String,
    lines: Vec<String>,
    next: u32,
    next_local: u8,
    scopes: Vec<Scope>,
    slots: BTreeSet<u8>,
    calls: BTreeSet<Fid>,
}

impl Fb<'_> {
    fn r(&self, v: V) -> String {
        format!("$f{}_{}", self.fid.0, v.0)
    }
    fn rm(&self, v: M) -> String {
        format!("$f{}_{}", self.fid.0, v.0)
    }
    fn fresh(&mut self) -> u32 {
        let n = self.next;
        self.next += 1;
        n
    }
    fn node(&mut self, rhs: &str) -> u32 {
        let n = self.fresh();
        let line = format!("node $f{}_{n} = {rhs}", self.fid.0);
        self.lines.push(line);
        n
    }

    /// Interns a string constant in the module data segment.
    pub fn cd(&mut self, s: &str) -> Cd {
        self.m.cd(s.as_bytes())
    }

    /// Function parameter `i` (a local slot).
    #[must_use]
    pub fn param(&self, i: u8) -> Var {
        Var(i)
    }

    /// `i64` constant.
    pub fn c(&mut self, v: i64) -> V {
        V(self.node(&format!("ConstI64 i64x1 const_i64={v}")))
    }

    fn bin(&mut self, op: &str, a: V, b: V) -> V {
        let s = format!("{op} i64x1 a={} b={}", self.r(a), self.r(b));
        V(self.node(&s))
    }
    /// `a + b`.
    pub fn add(&mut self, a: V, b: V) -> V {
        self.bin("Add", a, b)
    }
    /// `a + k`.
    pub fn addk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.add(a, kv)
    }
    /// `a - b`.
    pub fn sub(&mut self, a: V, b: V) -> V {
        self.bin("Sub", a, b)
    }
    /// `a * b`.
    pub fn mul(&mut self, a: V, b: V) -> V {
        self.bin("Mul", a, b)
    }
    /// `a * k`.
    pub fn mulk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.mul(a, kv)
    }
    /// Checked `a / b` (traps 72 on `/0`; callers only divide by non-zero constants).
    pub fn div(&mut self, a: V, b: V) -> V {
        self.bin("Div", a, b)
    }
    /// `a / k` for a non-zero constant.
    pub fn divk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.div(a, kv)
    }
    /// `a % k` for a non-zero constant.
    pub fn remk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.bin("Rem", a, kv)
    }
    /// `a & b`.
    pub fn and(&mut self, a: V, b: V) -> V {
        self.bin("BitAnd", a, b)
    }
    /// `a & k`.
    pub fn andk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.and(a, kv)
    }
    /// `a | b`.
    pub fn or(&mut self, a: V, b: V) -> V {
        self.bin("BitOr", a, b)
    }
    /// `a << k`.
    pub fn shlk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.bin("Shl", a, kv)
    }
    /// Logical `a >> k`.
    pub fn shrk(&mut self, a: V, k: i64) -> V {
        let kv = self.c(k);
        self.bin("ShrU", a, kv)
    }

    fn cmp(&mut self, op: &str, a: V, b: V) -> M {
        let s = format!("{op} maskx1 a={} b={}", self.r(a), self.r(b));
        M(self.node(&s))
    }
    /// `a < b` (signed).
    pub fn lt(&mut self, a: V, b: V) -> M {
        self.cmp("CmpLt", a, b)
    }
    /// `a > b` (signed).
    pub fn gt(&mut self, a: V, b: V) -> M {
        self.cmp("CmpGt", a, b)
    }
    /// `a == b`.
    pub fn eq(&mut self, a: V, b: V) -> M {
        self.cmp("CmpEq", a, b)
    }
    /// `a >= b`.
    pub fn ge(&mut self, a: V, b: V) -> M {
        let l = self.lt(a, b);
        self.not(l)
    }
    /// `a <= b`.
    pub fn le(&mut self, a: V, b: V) -> M {
        let g = self.gt(a, b);
        self.not(g)
    }
    /// `a != b`.
    pub fn ne(&mut self, a: V, b: V) -> M {
        let e = self.eq(a, b);
        self.not(e)
    }
    /// `a == k`.
    pub fn eqk(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.eq(a, kv)
    }
    /// `a != k`.
    pub fn nek(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.ne(a, kv)
    }
    /// `a < k`.
    pub fn ltk(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.lt(a, kv)
    }
    /// `a > k`.
    pub fn gtk(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.gt(a, kv)
    }
    /// `a >= k`.
    pub fn gek(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.ge(a, kv)
    }
    /// `a <= k`.
    pub fn lek(&mut self, a: V, k: i64) -> M {
        let kv = self.c(k);
        self.le(a, kv)
    }
    /// `lo <= a <= hi`.
    pub fn in_range(&mut self, a: V, lo: i64, hi: i64) -> M {
        let x = self.gek(a, lo);
        let y = self.lek(a, hi);
        self.mand(x, y)
    }
    /// Mask NOT.
    pub fn not(&mut self, m: M) -> M {
        let s = format!("MaskNot maskx1 a={} b=0", self.rm(m));
        M(self.node(&s))
    }
    /// Mask AND.
    pub fn mand(&mut self, a: M, b: M) -> M {
        let s = format!("MaskAnd maskx1 a={} b={}", self.rm(a), self.rm(b));
        M(self.node(&s))
    }
    /// Mask OR.
    pub fn mor(&mut self, a: M, b: M) -> M {
        let s = format!("MaskOr maskx1 a={} b={}", self.rm(a), self.rm(b));
        M(self.node(&s))
    }
    /// `v != 0` as a mask.
    pub fn truthy(&mut self, v: V) -> M {
        self.nek(v, 0)
    }

    /// Allocates a new local slot initialised to `init` (emitted in the current scope; declare
    /// locals at function top level when they are read after a nested scope).
    ///
    /// # Errors
    /// [`IrError::TooManyLocals`] past 64 slots.
    pub fn var(&mut self, init: V) -> Result<Var, IrError> {
        if self.next_local >= 64 {
            return Err(IrError::TooManyLocals(self.name.clone()));
        }
        let v = Var(self.next_local);
        self.next_local += 1;
        self.set(v, init);
        Ok(v)
    }
    /// Local with constant initial value.
    ///
    /// # Errors
    /// [`IrError::TooManyLocals`] past 64 slots.
    pub fn vark(&mut self, init: i64) -> Result<Var, IrError> {
        let c = self.c(init);
        self.var(c)
    }
    /// Writes a local.
    pub fn set(&mut self, var: Var, v: V) {
        let s = format!("LocalSet i64x1 a={} b={}", var.0, self.r(v));
        self.node(&s);
    }
    /// Writes a constant to a local.
    pub fn setk(&mut self, var: Var, k: i64) {
        let c = self.c(k);
        self.set(var, c);
    }
    /// Reads a local.
    pub fn get(&mut self, var: Var) -> V {
        V(self.node(&format!("LocalGet i64x1 a={} b=0", var.0)))
    }
    /// `var += k`.
    pub fn inc(&mut self, var: Var, k: i64) {
        let g = self.get(var);
        let n = self.addk(g, k);
        self.set(var, n);
    }

    /// Byte load (zero-extended to i64).
    pub fn ld8(&mut self, slot: u8, idx: V) -> V {
        self.slots.insert(slot);
        let s = format!("RegionLoad u8x1 a={slot} b={}", self.r(idx));
        let b = V(self.node(&s));
        let s = format!("Cast i64x1 a={} b=0", self.r(b));
        V(self.node(&s))
    }
    /// Byte store (`v & 0xff`).
    pub fn st8(&mut self, slot: u8, idx: V, v: V) {
        self.slots.insert(slot);
        let low = self.andk(v, 0xff);
        let s = format!("Cast u8x1 a={} b=0", self.r(low));
        let b = V(self.node(&s));
        let s = format!(
            "RegionStore u8x1 a={slot} b={} c={}",
            self.r(idx),
            self.r(b)
        );
        self.node(&s);
    }
    /// Word load.
    pub fn ld64(&mut self, slot: u8, idx: V) -> V {
        self.slots.insert(slot);
        let s = format!("RegionLoad i64x1 a={slot} b={}", self.r(idx));
        V(self.node(&s))
    }
    /// Word store.
    pub fn st64(&mut self, slot: u8, idx: V, v: V) {
        self.slots.insert(slot);
        let s = format!(
            "RegionStore i64x1 a={slot} b={} c={}",
            self.r(idx),
            self.r(v)
        );
        self.node(&s);
    }
    /// Word load at a constant index.
    pub fn ld64k(&mut self, slot: u8, idx: i64) -> V {
        let i = self.c(idx);
        self.ld64(slot, i)
    }
    /// Word store at a constant index.
    pub fn st64k(&mut self, slot: u8, idx: i64, v: V) {
        let i = self.c(idx);
        self.st64(slot, i, v);
    }
    /// Region length (elements).
    pub fn rlen(&mut self, slot: u8) -> V {
        self.slots.insert(slot);
        V(self.node(&format!("RegionLen i64x1 a={slot} b=0")))
    }
    /// Resets a region to `len` zeroed elements.
    pub fn rnew(&mut self, slot: u8, elem: Elem, len: V) {
        self.slots.insert(slot);
        let s = format!("RegionNew {} a={slot} b={}", elem.lane(), self.r(len));
        self.node(&s);
    }
    /// Grows a region by `delta` elements (`RegionGrow`); the new tail is zeroed.
    pub fn rgrow(&mut self, slot: u8, delta: V) {
        self.slots.insert(slot);
        let s = format!("RegionGrow i64x1 a={slot} b={}", self.r(delta));
        self.node(&s);
    }
    /// Byte from data segment 0.
    pub fn cd8(&mut self, off: V) -> V {
        let s = format!("ConstDataLoad u8x1 a=0 b={}", self.r(off));
        let b = V(self.node(&s));
        let s = format!("Cast i64x1 a={} b=0", self.r(b));
        V(self.node(&s))
    }

    /// Calls a function (0..=4 arguments).
    ///
    /// # Errors
    /// [`IrError::Arity`] when the argument count does not match the declaration.
    pub fn call(&mut self, fid: Fid, args: &[V]) -> Result<V, IrError> {
        let arity = self.m.arity_of(fid)?;
        if args.len() != usize::from(arity) || args.len() > 4 {
            return Err(IrError::Arity(self.name.clone(), args.len()));
        }
        self.calls.insert(fid);
        let a0 = args
            .first()
            .map_or_else(|| "none".to_string(), |v| self.r(*v));
        let a1 = args
            .get(1)
            .map_or_else(|| "none".to_string(), |v| self.r(*v));
        if args.len() > 2 {
            let a2 = args
                .get(2)
                .map_or_else(|| "none".to_string(), |v| self.r(*v));
            let a3 = args
                .get(3)
                .map_or_else(|| "none".to_string(), |v| self.r(*v));
            self.node(&format!("CallArg i64x1 a={a2} b={a3}"));
        }
        Ok(V(
            self.node(&format!("Call i64x1 a={} b={a0} c={a1}", fid.0))
        ))
    }

    /// `RegionLease` on a `u8` slot (before `FfiBuf` `ptr_ro` / `ptr_nul`).
    pub fn lease(&mut self, slot: u8) {
        self.slots.insert(slot);
        self.node(&format!("RegionLease u8x1 a={slot} b=0"));
    }
    /// `RegionEndLease` (after the `FfiCall`).
    pub fn end_lease(&mut self, slot: u8) {
        self.slots.insert(slot);
        self.node(&format!("RegionEndLease u8x1 a={slot} b=0"));
    }
    /// `FfiBuf`: a `[off, off+len)` window of `slot` passed to C as a pointer.
    pub fn ffi_buf(&mut self, slot: u8, kind: Ptr, off: V, len: V) -> V {
        self.slots.insert(slot);
        let s = format!(
            "FfiBuf i64x1 a={slot} b={} c={} d={}",
            kind.name(),
            self.r(off),
            self.r(len)
        );
        V(self.node(&s))
    }
    /// A C `NULL` pointer argument (`off=-1 len=0` over `slot`).
    pub fn ffi_null(&mut self, slot: u8, kind: Ptr) -> V {
        let off = self.c(-1);
        let len = self.c(0);
        self.ffi_buf(slot, kind, off, len)
    }
    /// `FfiCall` with 0..=6 arguments (arguments 4..6 go through a leading `CallArg proof=1`).
    ///
    /// # Errors
    /// [`IrError::Arity`] for more than 6 arguments.
    pub fn ffi_call(&mut self, id: Ffi, args: &[V]) -> Result<V, IrError> {
        if args.len() > 6 {
            return Err(IrError::Arity(self.name.clone(), args.len()));
        }
        let a = |f: &Self, i: usize| args.get(i).map_or_else(|| "none".to_string(), |v| f.r(*v));
        if args.len() > 3 {
            let line = format!(
                "CallArg i64x1 proof=1 a={} b={} c={}",
                a(self, 3),
                a(self, 4),
                a(self, 5)
            );
            self.node(&line);
        }
        let line = format!(
            "FfiCall i64x1 a={} b={} c={} d={}",
            id.0,
            a(self, 0),
            a(self, 1),
            a(self, 2)
        );
        Ok(V(self.node(&line)))
    }

    /// Returns from the function.
    pub fn ret(&mut self, v: V) {
        let s = format!("Return i64x1 a={} b=0", self.r(v));
        self.node(&s);
    }
    /// Returns a constant.
    pub fn retk(&mut self, k: i64) {
        let c = self.c(k);
        self.ret(c);
    }

    /// `if m { then }`.
    ///
    /// # Errors
    /// Propagates errors from the body.
    pub fn if_(
        &mut self,
        m: M,
        then: impl FnOnce(&mut Self) -> Result<(), IrError>,
    ) -> Result<(), IrError> {
        let s = format!("If i64x1 a={} b=0", self.rm(m));
        self.node(&s);
        self.scopes.push(Scope::If);
        then(self)?;
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        Ok(())
    }

    /// `if m { then } else { els }`.
    ///
    /// # Errors
    /// Propagates errors from the bodies.
    pub fn if_else(
        &mut self,
        m: M,
        then: impl FnOnce(&mut Self) -> Result<(), IrError>,
        els: impl FnOnce(&mut Self) -> Result<(), IrError>,
    ) -> Result<(), IrError> {
        let s = format!("If i64x1 a={} b=0", self.rm(m));
        self.node(&s);
        self.scopes.push(Scope::If);
        then(self)?;
        self.node("Else i64x1 a=0 b=0");
        els(self)?;
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        Ok(())
    }

    /// `if m { return k }`.
    ///
    /// # Errors
    /// Never in practice (kept for uniformity).
    pub fn ret_if(&mut self, m: M, k: i64) -> Result<(), IrError> {
        self.if_(m, |f| {
            f.retk(k);
            Ok(())
        })
    }

    /// `if m { return v }`.
    ///
    /// # Errors
    /// Never in practice (kept for uniformity).
    pub fn ret_v_if(&mut self, m: M, v: V) -> Result<(), IrError> {
        self.if_(m, |f| {
            f.ret(v);
            Ok(())
        })
    }

    /// A bounded loop: `Block / Loop(loop_bound=bound) / body / Br 0 / End / End`. The body must
    /// leave the loop with [`Fb::break_if`] / [`Fb::break_`]; the `loop_bound` proof makes the
    /// runtime trap (status 70) instead of spinning if it ever ran longer than `bound`.
    ///
    /// # Errors
    /// Propagates errors from the body.
    pub fn loop_(
        &mut self,
        bound: i64,
        body: impl FnOnce(&mut Self, Lp) -> Result<(), IrError>,
    ) -> Result<(), IrError> {
        let p = self.m.loop_proof(bound);
        self.node("Block i64x1 a=0 b=0");
        self.scopes.push(Scope::Block);
        let lp = Lp(self.scopes.len() - 1);
        self.node(&format!("Loop i64x1 proof={p} a=0 b=0"));
        self.scopes.push(Scope::Loop);
        body(self, lp)?;
        self.node("Br i64x1 a=0 b=0");
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        Ok(())
    }

    fn depth_to(&self, idx: usize) -> Result<usize, IrError> {
        if idx >= self.scopes.len() {
            return Err(IrError::StaleLoop(self.name.clone()));
        }
        Ok(self.scopes.len() - 1 - idx)
    }

    /// Leaves the loop when `m` holds.
    ///
    /// # Errors
    /// [`IrError::StaleLoop`] when used outside the loop.
    pub fn break_if(&mut self, lp: Lp, m: M) -> Result<(), IrError> {
        let d = self.depth_to(lp.0)?;
        let s = format!("BrIf i64x1 a={} b={d}", self.rm(m));
        self.node(&s);
        Ok(())
    }

    /// Leaves the loop.
    ///
    /// # Errors
    /// [`IrError::StaleLoop`] when used outside the loop.
    pub fn break_(&mut self, lp: Lp) -> Result<(), IrError> {
        let d = self.depth_to(lp.0)?;
        self.node(&format!("Br i64x1 a={d} b=0"));
        Ok(())
    }

    /// Jumps to the next iteration.
    ///
    /// # Errors
    /// [`IrError::StaleLoop`] when used outside the loop.
    pub fn continue_(&mut self, lp: Lp) -> Result<(), IrError> {
        let d = self.depth_to(lp.0 + 1)?;
        self.node(&format!("Br i64x1 a={d} b=0"));
        Ok(())
    }

    /// Counted loop `for i in from..to` (`to` evaluated once). `i` is a fresh local.
    ///
    /// # Errors
    /// Propagates errors from the body.
    pub fn for_range(
        &mut self,
        from: V,
        to: V,
        body: impl FnOnce(&mut Self, Var, Lp) -> Result<(), IrError>,
    ) -> Result<(), IrError> {
        let i = self.var(from)?;
        let end = self.var(to)?;
        self.loop_(LOOP_MAX, |f, lp| {
            let iv = f.get(i);
            let ev = f.get(end);
            let done = f.ge(iv, ev);
            f.break_if(lp, done)?;
            body(f, i, lp)?;
            f.inc(i, 1);
            Ok(())
        })
    }

    /// An unbounded loop (`Loop proof=0`); the module needs `cap DIVERGE`. Leave it with
    /// [`Fb::break_if`] / [`Fb::break_`].
    ///
    /// # Errors
    /// Propagates errors from the body.
    pub fn forever(
        &mut self,
        body: impl FnOnce(&mut Self, Lp) -> Result<(), IrError>,
    ) -> Result<(), IrError> {
        self.node("Block i64x1 a=0 b=0");
        self.scopes.push(Scope::Block);
        let lp = Lp(self.scopes.len() - 1);
        self.node("Loop i64x1 proof=0 a=0 b=0");
        self.scopes.push(Scope::Loop);
        body(self, lp)?;
        self.node("Br i64x1 a=0 b=0");
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        self.scopes.pop();
        self.node("End i64x1 a=0 b=0");
        Ok(())
    }

    /// `SysRead(fd, slot[off..off+len))` -> bytes read, 0 at EOF, < 0 on error (`cap STDIO`).
    pub fn sys_read(&mut self, fd: V, slot: u8, off: V, len: V) -> V {
        self.slots.insert(slot);
        let s = format!(
            "SysRead i64x1 a={} b={slot} c={} d={}",
            self.r(fd),
            self.r(off),
            self.r(len)
        );
        V(self.node(&s))
    }

    /// `SysWrite(fd, slot[off..off+len))` -> bytes written, < 0 on error (`cap STDIO`).
    pub fn sys_write(&mut self, fd: V, slot: u8, off: V, len: V) -> V {
        self.slots.insert(slot);
        let s = format!(
            "SysWrite i64x1 a={} b={slot} c={} d={}",
            self.r(fd),
            self.r(off),
            self.r(len)
        );
        V(self.node(&s))
    }

    /// `SysExit(code)`: ends the process (`cap STDIO`).
    pub fn sys_exit(&mut self, code: V) {
        let s = format!("SysExit i64x1 a={} b=0", self.r(code));
        self.node(&s);
    }

    /// Emits a raw comment line into the body.
    pub fn note(&mut self, text: &str) {
        self.lines.push(format!("# {text}"));
    }
}

/// Stable summary of a rendered module (for docs / tests).
#[must_use]
pub fn count_nodes(rls: &str) -> usize {
    rls.lines().filter(|l| l.starts_with("node ")).count()
}

/// Unused-import guard for `BTreeMap` in some builds.
#[allow(dead_code)]
type _Unused = BTreeMap<u8, u8>;
