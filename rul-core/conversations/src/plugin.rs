//! Link (`json_tape` + conversations), AOT-compile and call the conversations module.
//!
//! The only module with `unsafe`: `dlopen`/`dlsym` via `libloading` and calls into the loaded
//! exports. Safety rests on:
//!
//! * what the Rul verifier enforces before machine code exists: every export follows the RLFX
//!   v1 C-ABI (buffers as `*const RulSlice` / `*mut RulSliceMut`, result as [`RulAbiResult`]),
//!   the export prologue validates slice lengths against `region_decl` (negative status instead
//!   of an out-of-range access) and runtime faults become status 70..76;
//! * [`compile_linked`] refusing any module that does not declare both conversations exports
//!   ([`SYM_UTIL`], [`SYM_NORMALIZE`]) as `params=buf_ro(0),buf_mut(1) ret=i64`;
//! * [`Loaded`] calling only those two symbols, through [`Loaded::util`] / [`Loaded::normalize`].
//!   There is no public "call any symbol" API:
//!
//! ```compile_fail
//! fn any(lib: &rustsale_rul_conversations::plugin::Loaded) {
//!     let _ = lib.call_ro_mut("other_export", b"{}", 64);
//! }
//! ```

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use rul::bytecode::{ExportParamKind, ExportRetKind, RulProgram};

pub use crate::db::{SYM_CRM, SYM_DB};
pub use crate::ops::{SYM_NORMALIZE, SYM_UTIL};

/// Parameters both conversations exports must declare (`buf_ro(0),buf_mut(1)`).
const CONV_PARAMS: [ExportParamKind; 2] =
    [ExportParamKind::CallerBufRo, ExportParamKind::CallerBufMut];

/// `rul_abi_result_t` returned by every Rul C-ABI export.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RulAbiResult {
    /// `0` OK, `70..=76` trap, `-1..=-4` argument (slice) validation failure.
    pub status: i32,
    /// Reserved, always 0.
    pub reserved: u32,
    /// Raw return value bits (`i64`).
    pub bits: u64,
}

/// Errors from linking, compiling, loading or calling the module.
#[derive(Debug, thiserror::Error)]
pub enum PluginError {
    /// `.rls` text could not be assembled.
    #[error("assemble {0}: {1}")]
    Assemble(&'static str, String),
    /// The module must be `cap NONE`.
    #[error("conversations module must be `cap NONE`, got capability mask {0:#x}")]
    CapabilityNotAllowed(u64),
    /// Linking with the stdlib failed.
    #[error("link: {0}")]
    Link(String),
    /// Verification or AOT code generation failed.
    #[error("verify/AOT: {0}")]
    Compile(String),
    /// Writing the shared object failed.
    #[error("write image: {0}")]
    Io(#[from] std::io::Error),
    /// The module does not declare the conversations export ABI.
    #[error("conversations export {sym}: {reason}")]
    ExportSignature {
        /// Export symbol.
        sym: &'static str,
        /// What is wrong.
        reason: String,
    },
    /// `dlopen` / `dlsym` failed.
    #[error("load: {0}")]
    Load(String),
    /// Only Linux hosts can load the ELF image.
    #[error("loading Rul ELF images is only supported on Linux")]
    UnsupportedHost,
    /// Input larger than the ABI limit.
    #[error("input of {0} bytes exceeds RUSTSALE_BUF_MAX")]
    InputTooLarge(usize),
}

/// Largest caller buffer accepted by the exports (`RUSTSALE_BUF_MAX`).
pub const BUF_MAX: usize = 1_000_000;

/// A compiled, linked image.
#[derive(Debug, Clone)]
pub struct Image {
    elf: Vec<u8>,
    /// Functions in the linked program.
    pub func_count: usize,
    /// Region slots in the linked program.
    pub region_count: usize,
}

/// Checks that `program` declares [`SYM_UTIL`] and [`SYM_NORMALIZE`] with the signature
/// [`Loaded::util`] / [`Loaded::normalize`] call them through.
fn require_conv_exports(program: &RulProgram) -> Result<(), PluginError> {
    require_exports(program, &[SYM_UTIL, SYM_NORMALIZE])
}

fn require_exports(program: &RulProgram, syms: &[&'static str]) -> Result<(), PluginError> {
    let meta = program
        .decode_export_meta()
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    for &sym in syms {
        let bad = |reason: String| PluginError::ExportSignature { sym, reason };
        let got = meta
            .exports
            .iter()
            .find(|e| e.sym == sym)
            .ok_or_else(|| bad("not exported".to_owned()))?;
        let arity = usize::from(got.c_arity);
        let params = got.params.get(..arity).unwrap_or_default();
        if params != CONV_PARAMS.as_slice() || got.ret != ExportRetKind::I64 {
            return Err(bad(format!(
                "declared params={params:?} ret={:?}, expected params={CONV_PARAMS:?} ret=I64",
                got.ret
            )));
        }
    }
    Ok(())
}

/// Assembles `json_tape` and `source`, links them as a shared library (`cap NONE`), checks the
/// conversations export ABI and AOT-compiles the result for the host.
///
/// # Errors
/// [`PluginError`] for assemble / capability / link / export-signature / compile failures.
pub fn compile_linked(source: &str) -> Result<Image, PluginError> {
    let linked = link(source)?;
    require_conv_exports(&linked.program)?;
    aot(&linked)
}

/// Like [`compile_linked`] for the `db` module (`cap FFI`): the module must declare exactly the
/// FFI capability ([`rul::bytecode::CAP_FFI`]) and both [`SYM_DB`] and [`SYM_CRM`].
///
/// # Errors
/// [`PluginError`] for assemble / capability / link / export-signature / compile failures.
pub fn compile_db(source: &str) -> Result<Image, PluginError> {
    let json = rul::transpiler::assemble_rls(rul::mcp_catalog::STDLIB_JSON_TAPE_RLS)
        .map_err(|e| PluginError::Assemble("json_tape", e.to_string()))?;
    let db = rul::transpiler::assemble_rls(source)
        .map_err(|e| PluginError::Assemble("db", e.to_string()))?;
    if db.capability_mask != rul::bytecode::CAP_FFI {
        return Err(PluginError::CapabilityNotAllowed(db.capability_mask));
    }
    let linked = rul::linker::link_shared_modules(&[json, db], Some(rul::bytecode::CAP_FFI))
        .map_err(|e| PluginError::Link(e.to_string()))?;
    require_exports(&linked.program, &[SYM_DB, SYM_CRM])?;
    aot(&linked)
}

/// Links without the export check (unit tests of the builder only; the image has no callable
/// exports outside this crate).
#[cfg(test)]
pub(crate) fn compile_linked_any(source: &str) -> Result<Image, PluginError> {
    aot(&link(source)?)
}

fn link(source: &str) -> Result<rul::linker::LinkReport, PluginError> {
    let json = rul::transpiler::assemble_rls(rul::mcp_catalog::STDLIB_JSON_TAPE_RLS)
        .map_err(|e| PluginError::Assemble("json_tape", e.to_string()))?;
    let conv = rul::transpiler::assemble_rls(source)
        .map_err(|e| PluginError::Assemble("conversations", e.to_string()))?;
    if conv.capability_mask != rul::bytecode::CAP_NONE {
        return Err(PluginError::CapabilityNotAllowed(conv.capability_mask));
    }
    rul::linker::link_shared_modules(&[json, conv], Some(rul::bytecode::CAP_NONE))
        .map_err(|e| PluginError::Link(e.to_string()))
}

fn aot(linked: &rul::linker::LinkReport) -> Result<Image, PluginError> {
    let (elf, _report) = rul::aot::compile_shared_lib_elf64_bytes(&linked.program)
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    Ok(Image {
        elf,
        func_count: linked.func_count,
        region_count: linked.region_count,
    })
}

static NEXT_IMAGE: AtomicU64 = AtomicU64::new(0);

impl Image {
    /// Size of the shared object in bytes.
    #[must_use]
    pub fn len(&self) -> usize {
        self.elf.len()
    }

    /// `true` if the image is empty (never for a successful compile).
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.elf.is_empty()
    }

    /// Writes the image into `dir` under a unique name, `dlopen`s it and deletes the file.
    ///
    /// # Errors
    /// [`PluginError::Io`], [`PluginError::Load`] or [`PluginError::UnsupportedHost`].
    pub fn load(&self, dir: &Path) -> Result<Loaded, PluginError> {
        if !cfg!(target_os = "linux") {
            return Err(PluginError::UnsupportedHost);
        }
        let seq = NEXT_IMAGE.fetch_add(1, Ordering::Relaxed);
        let path: PathBuf = dir.join(format!("rul-conv-{}-{seq}.so", std::process::id()));
        std::fs::write(&path, &self.elf)?;
        // SAFETY: the image was produced by the Rul AOT backend from a verified program; its
        // ELF has no initialisers / constructors, so loading runs no module code.
        let lib = unsafe { libloading::Library::new(&path) };
        let removed = std::fs::remove_file(&path);
        let lib = lib.map_err(|e| PluginError::Load(e.to_string()))?;
        removed?;
        Ok(Loaded { lib })
    }
}

#[repr(C)]
struct RulSlice {
    ptr: *const c_void,
    byte_len: usize,
}

#[repr(C)]
struct RulSliceMut {
    ptr: *mut c_void,
    byte_len: usize,
}

type FnRoMut = unsafe extern "C" fn(*const RulSlice, *mut RulSliceMut) -> RulAbiResult;

/// A loaded image. Its only calls are the two conversations exports.
#[derive(Debug)]
pub struct Loaded {
    lib: libloading::Library,
}

/// Result of a `buf_ro(0), buf_mut(1)` export call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Call {
    /// Status 0 and a non-negative return: the bytes written to the output buffer.
    Ok(Vec<u8>),
    /// Status 0 and a negative return: an application error code (`RUSTSALE_E_*`).
    AppError(i64),
    /// Non-zero ABI status (trap 70..76 or slice validation -1..-4).
    Status(i32),
}

impl Loaded {
    /// `rustsale_conv_util(input, out[out_cap])`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing, [`PluginError::InputTooLarge`].
    pub fn util(&self, input: &[u8], out_cap: usize) -> Result<Call, PluginError> {
        // SAFETY: `compile_linked` checked `SYM_UTIL` is `buf_ro(0),buf_mut(1) ret=i64`.
        unsafe { self.call_ro_mut(SYM_UTIL, input, out_cap) }
    }

    /// `rustsale_conv_normalize(input, out[out_cap])`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing, [`PluginError::InputTooLarge`].
    pub fn normalize(&self, input: &[u8], out_cap: usize) -> Result<Call, PluginError> {
        // SAFETY: `compile_linked` checked `SYM_NORMALIZE` is `buf_ro(0),buf_mut(1) ret=i64`.
        unsafe { self.call_ro_mut(SYM_NORMALIZE, input, out_cap) }
    }

    /// `rustsale_db_exec(input, out[out_cap])` (`db.open` / `db.close` / `db.info`).
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing, [`PluginError::InputTooLarge`].
    pub fn db(&self, input: &[u8], out_cap: usize) -> Result<Call, PluginError> {
        // SAFETY: `compile_db` checked `SYM_DB` is `buf_ro(0),buf_mut(1) ret=i64`.
        unsafe { self.call_ro_mut(SYM_DB, input, out_cap) }
    }

    /// `rustsale_crm_exec(input, out[out_cap])` (`leads.*`, `util.lower`).
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing, [`PluginError::InputTooLarge`].
    pub fn crm(&self, input: &[u8], out_cap: usize) -> Result<Call, PluginError> {
        // SAFETY: `compile_db` checked `SYM_CRM` is `buf_ro(0),buf_mut(1) ret=i64`.
        unsafe { self.call_ro_mut(SYM_CRM, input, out_cap) }
    }

    /// Calls `sym` with `input` and an output buffer of `out_cap` bytes.
    ///
    /// # Safety
    /// `sym` must be an export of this image declared `params=buf_ro(0),buf_mut(1) ret=i64`.
    unsafe fn call_ro_mut(
        &self,
        sym: &str,
        input: &[u8],
        out_cap: usize,
    ) -> Result<Call, PluginError> {
        if input.len() > BUF_MAX || out_cap > BUF_MAX {
            return Err(PluginError::InputTooLarge(input.len().max(out_cap)));
        }
        let mut name = Vec::with_capacity(sym.len() + 1);
        name.extend_from_slice(sym.as_bytes());
        name.push(0);
        // SAFETY: the caller guarantees `sym` is declared `params=buf_ro(0),buf_mut(1)
        // ret=i64`, which `FnRoMut` matches; the pointer is used only while `self.lib` lives.
        let f: FnRoMut = unsafe { self.lib.get::<FnRoMut>(&name) }
            .map(|s| *s)
            .map_err(|e| PluginError::Load(e.to_string()))?;
        let mut out = vec![0u8; out_cap];
        let ro = RulSlice {
            ptr: if input.is_empty() {
                std::ptr::null()
            } else {
                input.as_ptr().cast()
            },
            byte_len: input.len(),
        };
        let mut rw = RulSliceMut {
            ptr: if out.is_empty() {
                std::ptr::null_mut()
            } else {
                out.as_mut_ptr().cast()
            },
            byte_len: out.len(),
        };
        // SAFETY: `ro` / `rw` describe `input` / `out`, which outlive the call; the prologue
        // checks their lengths and the module cannot grow or free caller-pinned buffers.
        let r = unsafe { f(&ro, &mut rw) };
        if r.status != 0 {
            return Ok(Call::Status(r.status));
        }
        let n = r.bits.cast_signed();
        if n < 0 {
            return Ok(Call::AppError(n));
        }
        let n = usize::try_from(n).unwrap_or(usize::MAX).min(out.len());
        out.truncate(n);
        Ok(Call::Ok(out))
    }
}

#[cfg(test)]
mod tests {
    use super::{compile_linked, compile_linked_any, Call, PluginError};
    use crate::gen::{base, IN, JSRC, OUT};
    use crate::ir::{CExport, Elem, Module};

    type Res<T> = Result<T, Box<dyn std::error::Error>>;

    /// A module whose only export is `smoke` (`buf_ro(0),buf_mut(1)`): json_tape parse + 4 nodes.
    fn smoke_module() -> Res<String> {
        let mut m = Module::new();
        let j = base(&mut m);
        let f = m.declare("smoke", 0, "-> node count");
        m.define(f, |b| {
            let n = b.rlen(IN);
            b.rnew(JSRC, Elem::U8, n);
            let zero = b.c(0);
            b.for_range(zero, n, |b, i, _| {
                let iv = b.get(i);
                let x = b.ld8(IN, iv);
                b.st8(JSRC, iv, x);
                Ok(())
            })?;
            b.call(j.init, &[])?;
            let n2 = b.rlen(IN);
            let r = b.call(j.parse, &[n2])?;
            let z = b.c(0);
            b.st8(OUT, z, r);
            let mut k = 1i64;
            for node in 0..4i64 {
                for f in [j.kind, j.off, j.len, j.next] {
                    let nv = b.c(node);
                    let v = b.call(f, &[nv])?;
                    let kv = b.c(k);
                    b.st8(OUT, kv, v);
                    k += 1;
                }
            }
            Ok(b.c(k))
        })?;
        m.c_export(CExport {
            fid: f,
            sym: "smoke",
            params: "buf_ro(0),buf_mut(1)",
        });
        Ok(m.render()?)
    }

    /// The IR links with the stdlib `json_tape` and calls through a `buf_ro`/`buf_mut` export.
    #[test]
    fn json_tape_links_with_c_export() -> Res<()> {
        let img = compile_linked_any(&smoke_module()?)?;
        let lib = img.load(&std::env::temp_dir())?;
        // SAFETY: `smoke` is declared `params=buf_ro(0),buf_mut(1)` and returns i64.
        let r = unsafe { lib.call_ro_mut("smoke", br#"{"a":[1,2,"x"]}"#, 32) }?;
        assert!(matches!(r, Call::Ok(_)), "{r:?}");
        Ok(())
    }

    /// L1 (#141): a module without the conversations exports is refused before codegen.
    #[test]
    fn compile_linked_refuses_other_exports() -> Res<()> {
        let err = compile_linked(&smoke_module()?).err();
        assert!(
            matches!(
                err,
                Some(PluginError::ExportSignature {
                    sym: super::SYM_UTIL,
                    ..
                })
            ),
            "{err:?}"
        );
        Ok(())
    }

    /// L1 (#141): right names with another signature are refused too.
    #[test]
    fn compile_linked_refuses_wrong_signature() -> Res<()> {
        let mut m = Module::new();
        let _ = base(&mut m);
        for sym in [super::SYM_UTIL, super::SYM_NORMALIZE] {
            let f = m.declare(sym, 0, "-> 0");
            m.define(f, |b| {
                let _ = b.rlen(IN);
                Ok(b.c(0))
            })?;
            m.c_export(CExport {
                fid: f,
                sym,
                params: "buf_ro(0)",
            });
        }
        let err = compile_linked(&m.render()?).err();
        assert!(
            matches!(err, Some(PluginError::ExportSignature { .. })),
            "{err:?}"
        );
        Ok(())
    }
}
