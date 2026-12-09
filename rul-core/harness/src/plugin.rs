//! In-process hot compile (`.rls` → verified `ET_DYN` image) and C-ABI loading of Rul plugins.
//!
//! This is the only module that contains `unsafe`: `dlopen`/`dlsym` through `libloading` and
//! calls into the loaded exports. Safety rests on two facts that the Rul verifier enforces
//! before any machine code exists:
//!
//! * every export follows the Section 5d (RLFX v1) convention (scalars by value, buffers as
//!   `*const RulSlice` / `*mut RulSliceMut`, result as [`RulAbiResult`] in registers), and
//! * the export prologue validates every slice length against its `region_decl` and returns
//!   a negative status instead of touching memory out of range; runtime faults are caught and
//!   reported as status 70..76.

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use rul::bytecode::CAP_NONE;

/// `rul_abi_result_t.status` value for a successful call.
pub const RUL_ABI_OK: i32 = 0;

/// `rul_abi_result_t` returned by every Rul C-ABI export.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RulAbiResult {
    /// `0` OK, `70..=76` trap, `-1..=-4` argument (slice) validation failure.
    pub status: i32,
    /// Reserved, always 0.
    pub reserved: u32,
    /// Raw return value bits (`i64` / `f64` bit pattern / 0 for void).
    pub bits: u64,
}

/// Runtime fault reported by a Rul export (AOT trap codes, `rul::aot::AOT_EXIT_*`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trap {
    /// 70: `AssertContract` saw NaN/Inf, or a `loop_bound` was exceeded.
    ContractFailed,
    /// 71: region / gather index out of bounds.
    OutOfBounds,
    /// 72: integer division by zero or `i64::MIN / -1`.
    IntDivision,
    /// 73: float-to-int cast out of range / NaN.
    CastOutOfRange,
    /// 74: region allocation / growth / caller-pinned buffer violation.
    RegionOom,
    /// 75: call depth or native stack exhausted.
    StackOverflow,
    /// 76: indirect call index outside its call table.
    IndirectCallOob,
}

impl Trap {
    /// Maps an ABI status to a trap, if it is one of 70..=76.
    #[must_use]
    pub fn from_status(status: i32) -> Option<Self> {
        Some(match status {
            rul::aot::AOT_EXIT_CONTRACT_FAILED => Self::ContractFailed,
            rul::aot::AOT_EXIT_GATHER_OOB => Self::OutOfBounds,
            rul::aot::AOT_EXIT_INT_DIV_ERR => Self::IntDivision,
            rul::aot::AOT_EXIT_CAST_ERR => Self::CastOutOfRange,
            rul::aot::AOT_EXIT_REGION_OOM => Self::RegionOom,
            rul::aot::AOT_EXIT_STACK_OVERFLOW => Self::StackOverflow,
            rul::aot::AOT_EXIT_INDIRECT_CALL_OOB => Self::IndirectCallOob,
            _ => return None,
        })
    }

    /// The ABI status code of this trap.
    #[must_use]
    pub fn status(self) -> i32 {
        match self {
            Self::ContractFailed => rul::aot::AOT_EXIT_CONTRACT_FAILED,
            Self::OutOfBounds => rul::aot::AOT_EXIT_GATHER_OOB,
            Self::IntDivision => rul::aot::AOT_EXIT_INT_DIV_ERR,
            Self::CastOutOfRange => rul::aot::AOT_EXIT_CAST_ERR,
            Self::RegionOom => rul::aot::AOT_EXIT_REGION_OOM,
            Self::StackOverflow => rul::aot::AOT_EXIT_STACK_OVERFLOW,
            Self::IndirectCallOob => rul::aot::AOT_EXIT_INDIRECT_CALL_OOB,
        }
    }
}

/// Errors from compiling, loading or calling a plugin.
#[derive(Debug, thiserror::Error)]
pub enum PluginError {
    /// `.rls` text could not be assembled.
    #[error("assemble .rls: {0}")]
    Assemble(String),
    /// AI rule plugins must declare `cap NONE`.
    #[error("AI rule plugins must be `cap NONE`, got capability mask {0:#x}")]
    CapabilityNotAllowed(u64),
    /// Verification or AOT code generation failed (e.g. a `Loop` without `loop_bound`).
    #[error("verify/AOT: {0}")]
    Compile(String),
    /// Writing the shared object failed.
    #[error("write plugin image: {0}")]
    Io(#[from] std::io::Error),
    /// `dlopen` / `dlsym` failed.
    #[error("load plugin: {0}")]
    Load(String),
    /// Loading Rul ELF images is only supported on Linux hosts in this harness.
    #[error("loading Rul ELF plugins is only supported on Linux")]
    UnsupportedHost,
    /// The export trapped (status 70..76).
    #[error("plugin trapped: {0:?}")]
    Trapped(Trap),
    /// The export rejected its arguments or returned an unknown status.
    #[error("plugin returned ABI status {0}")]
    AbiStatus(i32),
    /// Input buffer is larger than the plugin's `region_decl` maximum.
    #[error("input of {len} bytes exceeds plugin limit of {max} bytes")]
    InputTooLarge {
        /// Bytes supplied.
        len: usize,
        /// Maximum accepted.
        max: usize,
    },
    /// The export returned bits that do not decode to a valid verdict.
    #[error("plugin returned undecodable result {0:#x}")]
    BadResult(u64),
    /// Table rendering failed.
    #[error(transparent)]
    Table(#[from] crate::tables::TableError),
}

impl RulAbiResult {
    /// Turns a non-OK status into a [`PluginError`].
    ///
    /// # Errors
    /// [`PluginError::Trapped`] for 70..=76, [`PluginError::AbiStatus`] otherwise.
    pub fn ok_bits(self) -> Result<u64, PluginError> {
        if self.status == RUL_ABI_OK {
            return Ok(self.bits);
        }
        Err(match Trap::from_status(self.status) {
            Some(trap) => PluginError::Trapped(trap),
            None => PluginError::AbiStatus(self.status),
        })
    }
}

/// Wall-clock cost of turning `.rls` text into a loadable image.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompileTiming {
    /// Text → `RulProgram` (`assemble_rls`).
    pub assemble_ns: u64,
    /// O(N) static verification (from `AotCompileReport`).
    pub verify_ns: u64,
    /// Native code generation (from `AotCompileReport`).
    pub codegen_ns: u64,
    /// Verify + codegen, i.e. the AOT step (`AotCompileReport::total_compile_ns`).
    pub aot_ns: u64,
    /// Wall time from `.rls` text to ELF bytes (assemble + verify + codegen).
    pub end_to_end_ns: u64,
}

/// A verified, compiled plugin image.
#[derive(Debug, Clone)]
pub struct CompiledPlugin {
    elf: Vec<u8>,
    capability_mask: u64,
    timing: CompileTiming,
}

fn elapsed_ns(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX)
}

/// Compiles any shared-library `.rls` (no capability policy). Test/tooling use only; the AI
/// rule host must use [`compile_ai_rule_plugin`].
///
/// # Errors
/// [`PluginError::Assemble`] or [`PluginError::Compile`].
pub fn compile_rls(source: &str) -> Result<CompiledPlugin, PluginError> {
    let start = Instant::now();
    let program =
        rul::transpiler::assemble_rls(source).map_err(|e| PluginError::Assemble(e.to_string()))?;
    let assemble_ns = elapsed_ns(start);
    let (elf, report) = rul::aot::compile_shared_lib_elf64_bytes(&program)
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    let end_to_end_ns = elapsed_ns(start);
    Ok(CompiledPlugin {
        elf,
        capability_mask: program.capability_mask,
        timing: CompileTiming {
            assemble_ns,
            verify_ns: report.verify_ns,
            codegen_ns: report.codegen_ns,
            aot_ns: report.total_compile_ns,
            end_to_end_ns,
        },
    })
}

/// Compiles a customer AI rule plugin. Rejects anything but `cap NONE` before verification, so
/// a plugin can never reach syscalls, FFI, threads or unbounded loops / recursion.
///
/// # Errors
/// [`PluginError::CapabilityNotAllowed`], [`PluginError::Assemble`] or [`PluginError::Compile`].
pub fn compile_ai_rule_plugin(source: &str) -> Result<CompiledPlugin, PluginError> {
    let program =
        rul::transpiler::assemble_rls(source).map_err(|e| PluginError::Assemble(e.to_string()))?;
    if program.capability_mask != CAP_NONE {
        return Err(PluginError::CapabilityNotAllowed(program.capability_mask));
    }
    compile_rls(source)
}

static NEXT_IMAGE: AtomicU64 = AtomicU64::new(0);

impl CompiledPlugin {
    /// Compile timing for this image.
    #[must_use]
    pub fn timing(&self) -> CompileTiming {
        self.timing
    }

    /// Declared capability mask (`0` = `cap NONE`).
    #[must_use]
    pub fn capability_mask(&self) -> u64 {
        self.capability_mask
    }

    /// Size of the shared object in bytes.
    #[must_use]
    pub fn image_len(&self) -> usize {
        self.elf.len()
    }

    /// Writes the image into `dir` under a unique name, `dlopen`s it and deletes the file
    /// (the mapping stays valid). Nothing is left on disk.
    ///
    /// # Errors
    /// [`PluginError::Io`], [`PluginError::Load`] or [`PluginError::UnsupportedHost`].
    pub fn load(&self, dir: &Path) -> Result<LoadedPlugin, PluginError> {
        if !cfg!(target_os = "linux") {
            return Err(PluginError::UnsupportedHost);
        }
        let seq = NEXT_IMAGE.fetch_add(1, Ordering::Relaxed);
        let path: PathBuf = dir.join(format!("rul-plugin-{}-{seq}.so", std::process::id()));
        std::fs::write(&path, &self.elf)?;
        // SAFETY: the image was produced by the Rul AOT backend from a verified program; its
        // ELF has no initialisers / constructors, so loading runs no plugin code.
        let lib = unsafe { libloading::Library::new(&path) };
        let removed = std::fs::remove_file(&path);
        let lib = lib.map_err(|e| PluginError::Load(e.to_string()))?;
        removed?;
        Ok(LoadedPlugin { lib })
    }
}

/// `{ const void* ptr; size_t byte_len; }` — caller-owned read-only buffer.
#[repr(C)]
struct RulSlice {
    ptr: *const c_void,
    byte_len: usize,
}

/// `{ void* ptr; size_t byte_len; }` — caller-owned, plugin-writable buffer.
#[repr(C)]
struct RulSliceMut {
    ptr: *mut c_void,
    byte_len: usize,
}

fn slice_of<T>(data: &[T]) -> RulSlice {
    RulSlice {
        ptr: if data.is_empty() {
            std::ptr::null()
        } else {
            data.as_ptr().cast()
        },
        byte_len: std::mem::size_of_val(data),
    }
}

type FnI64 = unsafe extern "C" fn(i64) -> RulAbiResult;
type FnI64I64 = unsafe extern "C" fn(i64, i64) -> RulAbiResult;
type FnF64 = unsafe extern "C" fn(f64) -> RulAbiResult;
type FnRo = unsafe extern "C" fn(*const RulSlice) -> RulAbiResult;
type FnRoI64 = unsafe extern "C" fn(*const RulSlice, i64) -> RulAbiResult;
type FnMut = unsafe extern "C" fn(*mut RulSliceMut) -> RulAbiResult;
type FnRoRoRoF64F64 = unsafe extern "C" fn(
    *const RulSlice,
    *const RulSlice,
    *const RulSlice,
    f64,
    f64,
) -> RulAbiResult;

/// A loaded plugin image. Calls take the export symbol and typed arguments; the caller must
/// pick the method that matches the export's `c_export ... params=` declaration.
#[derive(Debug)]
pub struct LoadedPlugin {
    lib: libloading::Library,
}

impl LoadedPlugin {
    fn symbol<T: Copy>(&self, sym: &str) -> Result<T, PluginError> {
        let mut name = Vec::with_capacity(sym.len() + 1);
        name.extend_from_slice(sym.as_bytes());
        name.push(0);
        // SAFETY: `T` is one of the private `extern "C"` fn types above; each public caller
        // documents that it must match the export's RLFX signature. The pointer is only used
        // while `self.lib` is alive (it is copied out but never escapes `&self` methods).
        let s = unsafe { self.lib.get::<T>(&name) };
        s.map(|s| *s).map_err(|e| PluginError::Load(e.to_string()))
    }

    /// Calls an export declared `params=i64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_i64(&self, sym: &str, a: i64) -> Result<RulAbiResult, PluginError> {
        let f: FnI64 = self.symbol(sym)?;
        // SAFETY: matching RLFX signature; scalar arguments only.
        Ok(unsafe { f(a) })
    }

    /// Calls an export declared `params=i64,i64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_i64_i64(&self, sym: &str, a: i64, b: i64) -> Result<RulAbiResult, PluginError> {
        let f: FnI64I64 = self.symbol(sym)?;
        // SAFETY: matching RLFX signature; scalar arguments only.
        Ok(unsafe { f(a, b) })
    }

    /// Calls an export declared `params=f64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_f64(&self, sym: &str, x: f64) -> Result<RulAbiResult, PluginError> {
        let f: FnF64 = self.symbol(sym)?;
        // SAFETY: matching RLFX signature; scalar arguments only.
        Ok(unsafe { f(x) })
    }

    /// Calls an export declared `params=buf_ro(slot)`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_buf_ro(&self, sym: &str, buf: &[u8]) -> Result<RulAbiResult, PluginError> {
        let f: FnRo = self.symbol(sym)?;
        let s = slice_of(buf);
        // SAFETY: `s` describes `buf`, which outlives the call; the prologue checks its length.
        Ok(unsafe { f(&s) })
    }

    /// Calls an export declared `params=buf_ro(slot),i64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_buf_ro_i64(
        &self,
        sym: &str,
        buf: &[u8],
        a: i64,
    ) -> Result<RulAbiResult, PluginError> {
        let f: FnRoI64 = self.symbol(sym)?;
        let s = slice_of(buf);
        // SAFETY: `s` describes `buf`, which outlives the call; the prologue checks its length.
        Ok(unsafe { f(&s, a) })
    }

    /// Calls an export declared `params=buf_mut(slot)` over an `i64` region.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_buf_mut_i64(
        &self,
        sym: &str,
        buf: &mut [i64],
    ) -> Result<RulAbiResult, PluginError> {
        let f: FnMut = self.symbol(sym)?;
        let mut s = RulSliceMut {
            ptr: if buf.is_empty() {
                std::ptr::null_mut()
            } else {
                buf.as_mut_ptr().cast()
            },
            byte_len: std::mem::size_of_val(buf),
        };
        // SAFETY: `s` describes `buf` (8-byte aligned i64s), exclusively borrowed for the call;
        // the plugin cannot grow / free caller-pinned buffers (that traps 74).
        Ok(unsafe { f(&mut s) })
    }

    /// Calls an export declared `params=buf_ro(a),buf_ro(b),buf_ro(c i64),f64,f64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] if the symbol is missing.
    pub fn call_ro_ro_i64s_f64_f64(
        &self,
        sym: &str,
        a: &[u8],
        b: &[u8],
        c: &[i64],
        x: f64,
        y: f64,
    ) -> Result<RulAbiResult, PluginError> {
        let f: FnRoRoRoF64F64 = self.symbol(sym)?;
        let (sa, sb, sc) = (slice_of(a), slice_of(b), slice_of(c));
        // SAFETY: the three slices describe borrowed buffers that outlive the call.
        Ok(unsafe { f(&sa, &sb, &sc, x, y) })
    }
}
