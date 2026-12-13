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
//!
//! Images are staged like the AI rule plugin harness (#134): an anonymous, sealed `memfd`
//! (no file on any filesystem, no name to guess, immutable before `dlopen`); only if the kernel
//! cannot give an executable memfd, a fresh `mkdtemp` directory (0700) with a random file
//! created `O_CREAT|O_EXCL|O_NOFOLLOW`, removed right after `dlopen`.

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::path::Path;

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

/// Assembles `json_tape` and the stdio worker module (`cap STDIO|DIVERGE|FFI`), links them and
/// AOT-compiles the standalone executable to `out_path` (`chmod 0755`).
///
/// # Errors
/// [`PluginError`] for assemble / capability / link / compile failures.
pub fn compile_worker_executable(source: &str, out_path: &Path) -> Result<(), PluginError> {
    let want_cap = rul::bytecode::CAP_STDIO | rul::bytecode::CAP_DIVERGE | rul::bytecode::CAP_FFI;
    let json = rul::transpiler::assemble_rls(rul::mcp_catalog::STDLIB_JSON_TAPE_RLS)
        .map_err(|e| PluginError::Assemble("json_tape", e.to_string()))?;
    let worker = rul::transpiler::assemble_rls(source)
        .map_err(|e| PluginError::Assemble("worker", e.to_string()))?;
    if worker.capability_mask != want_cap {
        return Err(PluginError::CapabilityNotAllowed(worker.capability_mask));
    }
    let linked = rul::linker::link_modules(
        &[json, worker],
        &rul::linker::LinkOptions {
            entry_export: None,
            capability_mask: Some(want_cap),
        },
    )
    .map_err(|e| PluginError::Link(e.to_string()))?;
    rul::aot::compile_rl_to_executable(&linked.program, out_path)
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    Ok(())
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

    /// Loads the image from a sealed `memfd`. If the kernel cannot provide an executable
    /// memfd, falls back to a private `mkdtemp` directory created under `fallback_base`.
    /// Nothing is left on disk either way.
    ///
    /// # Errors
    /// [`PluginError::Io`], [`PluginError::Load`] or [`PluginError::UnsupportedHost`].
    pub fn load(&self, fallback_base: &Path) -> Result<Loaded, PluginError> {
        #[cfg(target_os = "linux")]
        {
            match stage::load_memfd(&self.elf) {
                Ok((lib, fd)) => Ok(Loaded {
                    lib,
                    _image_fd: Some(fd),
                    backing: ImageBacking::Memfd,
                }),
                Err(memfd_err) => match stage::load_private_dir(&self.elf, fallback_base) {
                    Ok(lib) => Ok(Loaded {
                        lib,
                        _image_fd: None,
                        backing: ImageBacking::PrivateDir,
                    }),
                    Err(dir_err) => Err(PluginError::Load(format!(
                        "memfd: {memfd_err}; private dir fallback: {dir_err}"
                    ))),
                },
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = fallback_base;
            Err(PluginError::UnsupportedHost)
        }
    }

    /// Loads through the private-directory fallback only (hosts without `memfd_create`, tests).
    ///
    /// # Errors
    /// See [`Image::load`].
    pub fn load_from_private_dir(&self, base: &Path) -> Result<Loaded, PluginError> {
        #[cfg(target_os = "linux")]
        {
            let lib = stage::load_private_dir(&self.elf, base)?;
            Ok(Loaded {
                lib,
                _image_fd: None,
                backing: ImageBacking::PrivateDir,
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = base;
            Err(PluginError::UnsupportedHost)
        }
    }
}

/// Where a loaded image lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageBacking {
    /// Anonymous sealed `memfd` (`/memfd:rul-conv`), never on a filesystem.
    Memfd,
    /// Fallback: random file in a fresh 0700 `mkdtemp` directory, removed after `dlopen`.
    PrivateDir,
}

/// Image staging: sealed memfd, or a private `mkdtemp` directory (same scheme as the #134
/// AI rule harness, `rul-core/harness/src/plugin.rs`).
#[cfg(target_os = "linux")]
mod stage {
    use std::ffi::{CStr, OsString};
    use std::fs::{File, OpenOptions};
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::{Path, PathBuf};

    use super::PluginError;

    pub(super) const MEMFD_NAME: &CStr = c"rul-conv";

    fn dlopen(path: &Path) -> Result<libloading::Library, PluginError> {
        // SAFETY: the image was produced by the Rul AOT backend from a verified `cap NONE`
        // program; its ELF has no DT_NEEDED and no initialisers / constructors, so loading runs
        // no module code and pulls in no other library.
        unsafe { libloading::Library::new(path) }.map_err(|e| PluginError::Load(e.to_string()))
    }

    fn memfd() -> std::io::Result<OwnedFd> {
        let flags = libc::MFD_CLOEXEC | libc::MFD_ALLOW_SEALING;
        // SAFETY: `MEMFD_NAME` is NUL-terminated and static; the call takes no other pointers
        // and returns a new descriptor or -1.
        let mut fd = unsafe { libc::memfd_create(MEMFD_NAME.as_ptr(), flags | libc::MFD_EXEC) };
        if fd < 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::EINVAL) {
            // Kernels before 6.3 do not know MFD_EXEC; their memfds are executable anyway.
            // SAFETY: as above.
            fd = unsafe { libc::memfd_create(MEMFD_NAME.as_ptr(), flags) };
        }
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `fd` is a fresh descriptor that nothing else owns.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// Writes the image into a memfd, seals it (no write / grow / shrink / further seals) and
    /// `dlopen`s it through `/proc/self/fd/N`.
    ///
    /// Returns the descriptor too: it must stay open while the library is loaded. glibc
    /// identifies loaded objects by path, so if the fd were closed, the next memfd would reuse
    /// the number and `dlopen("/proc/self/fd/N")` would hand back the previous image.
    pub(super) fn load_memfd(elf: &[u8]) -> Result<(libloading::Library, OwnedFd), PluginError> {
        let mut file = File::from(memfd()?);
        file.write_all(elf)?;
        let seals =
            libc::F_SEAL_WRITE | libc::F_SEAL_GROW | libc::F_SEAL_SHRINK | libc::F_SEAL_SEAL;
        // SAFETY: plain fcntl on a descriptor we own; no pointers involved.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_ADD_SEALS, seals) } != 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        let lib = dlopen(Path::new(&format!("/proc/self/fd/{}", file.as_raw_fd())))?;
        Ok((lib, OwnedFd::from(file)))
    }

    /// A `mkdtemp` directory (mode 0700, unpredictable name), removed on drop when empty.
    struct PrivateDir(PathBuf);

    impl Drop for PrivateDir {
        fn drop(&mut self) {
            // Best effort: the directory only ever holds the image, which is removed first.
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    fn make_private_dir(base: &Path) -> std::io::Result<PrivateDir> {
        let mut template = base.join("rul-conv-XXXXXX").into_os_string().into_vec();
        template.push(0);
        // SAFETY: `template` is a writable, NUL-terminated buffer ending in "XXXXXX" that
        // outlives the call; mkdtemp only rewrites those six bytes in place.
        let made = unsafe { libc::mkdtemp(template.as_mut_ptr().cast()) };
        if made.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        template.pop();
        Ok(PrivateDir(PathBuf::from(OsString::from_vec(template))))
    }

    /// 24 hex chars (96 bits) from the kernel CSPRNG. Fails instead of falling back to a weaker
    /// name (#149): without `getrandom` the image is not staged. `EINTR` and short reads retry.
    fn random_name() -> std::io::Result<String> {
        let mut bytes = [0_u8; 12];
        let mut filled = 0;
        while let Some(rest) = bytes.get_mut(filled..).filter(|r| !r.is_empty()) {
            // SAFETY: `rest` is a valid writable buffer of `rest.len()` bytes for the whole call.
            let n = unsafe { libc::getrandom(rest.as_mut_ptr().cast(), rest.len(), 0) };
            match usize::try_from(n) {
                Ok(0) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "getrandom returned no bytes",
                    ));
                }
                Ok(k) => filled = filled.saturating_add(k.min(rest.len())),
                Err(_) => {
                    let e = std::io::Error::last_os_error();
                    if e.kind() != std::io::ErrorKind::Interrupted {
                        return Err(e);
                    }
                }
            }
        }
        Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
    }

    /// `dir/name` with `O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`, mode 0600: fails instead of
    /// following or truncating anything already there, symlinks included.
    fn create_image_file(dir: &Path, name: &str) -> std::io::Result<(PathBuf, File)> {
        let path = dir.join(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)?;
        Ok((path, file))
    }

    pub(super) fn load_private_dir(
        elf: &[u8],
        base: &Path,
    ) -> Result<libloading::Library, PluginError> {
        let dir = make_private_dir(base)?;
        let name = format!("{}.so", random_name()?);
        let (path, mut file) = create_image_file(&dir.0, &name)?;
        let written = file.write_all(elf);
        drop(file);
        let lib = match written {
            Ok(()) => dlopen(&path),
            Err(e) => Err(e.into()),
        };
        let removed = std::fs::remove_file(&path);
        drop(dir);
        let lib = lib?;
        removed?;
        Ok(lib)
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
    // Field order is drop order: `dlclose` first, then the memfd is closed, so its fd number
    // cannot be reused while glibc still knows the image as `/proc/self/fd/N`.
    lib: libloading::Library,
    #[cfg(target_os = "linux")]
    _image_fd: Option<std::os::fd::OwnedFd>,
    backing: ImageBacking,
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
    /// How the image was staged for `dlopen`.
    #[must_use]
    pub fn backing(&self) -> ImageBacking {
        self.backing
    }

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
