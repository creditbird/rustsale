//! In-process hot compile (`.rls` → verified `ET_DYN` image) and C-ABI loading of Rul plugins.
//!
//! This is the only module that contains `unsafe`: `memfd_create` / `mkdtemp`, `dlopen` /
//! `dlsym` through `libloading`, and calls into the loaded exports. Safety rests on three facts,
//! all established before any machine code exists:
//!
//! * the plugin is `cap NONE` (no syscalls, FFI, threads, recursion or unbounded loops),
//! * every export follows the Section 5d (RLFX v1) convention (scalars by value, buffers as
//!   `*const RulSlice` / `*mut RulSliceMut`, result as [`RulAbiResult`] in registers) and the
//!   export prologue validates every slice length against its `region_decl`, returning a
//!   negative status instead of touching memory out of range; runtime faults come back as
//!   status 70..76, and
//! * the host only ever calls the two AI rule exports, through fixed Rust signatures, and only
//!   after [`compile_ai_rule_plugin`] checked that the plugin declares exactly those C
//!   signatures. There is no public "call any symbol with any signature" API.
//!
//! Images are loaded from an anonymous, sealed `memfd` (no file on any filesystem, no name to
//! guess, immutable before `dlopen`). Only if the kernel has no `memfd_create` (or refuses an
//! executable memfd) the image goes to a fresh `mkdtemp` directory (mode 0700) under a random
//! name, created with `O_CREAT | O_EXCL | O_NOFOLLOW` (mode 0600), and is removed right after
//! `dlopen`.

#![allow(unsafe_code)]

use std::ffi::c_void;
use std::path::Path;
use std::time::Instant;

use rul::bytecode::{ExportParamKind, ExportRetKind, RulProgram, CAP_NONE};

/// `rul_abi_result_t.status` value for a successful call.
pub const RUL_ABI_OK: i32 = 0;

/// Export symbol of the intent classifier.
pub const SYM_CLASSIFY: &str = "rul_ai_classify_intent";
/// Export symbol of the reply policy gate.
pub const SYM_POLICY: &str = "rul_ai_policy_decide";

/// C signature every AI rule plugin must declare for one export.
struct ExportSig {
    sym: &'static str,
    params: &'static [ExportParamKind],
    ret: ExportRetKind,
}

/// The AI rule plugin ABI. [`LoadedPlugin::classify_intent`] / [`LoadedPlugin::policy_decide`]
/// call these symbols through exactly these signatures.
const AI_RULE_EXPORTS: [ExportSig; 2] = [
    ExportSig {
        sym: SYM_CLASSIFY,
        params: &[ExportParamKind::CallerBufRo],
        ret: ExportRetKind::I64,
    },
    ExportSig {
        sym: SYM_POLICY,
        params: &[
            ExportParamKind::CallerBufRo,
            ExportParamKind::CallerBufRo,
            ExportParamKind::CallerBufRo,
            ExportParamKind::F64,
            ExportParamKind::F64,
        ],
        ret: ExportRetKind::I64,
    },
];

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

/// A v4 plugin limit that v3 does not have. Exceeding one is never a silent refusal: the host
/// gets [`PluginError::exceeded_limit`] and must answer with the v3 core instead
/// (see `docs/v4/AI_RULE_PLUGINS.md`, "Limits and v3 fallback").
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AiRuleLimit {
    /// A normalised text buffer is larger than `MAX_TEXT_BYTES` (262 144 bytes).
    InputBytes,
    /// More than `MAX_FORBIDDEN_WORDS` (31) forbidden words.
    ForbiddenWordCount,
    /// A forbidden word is empty or longer than 255 bytes.
    ForbiddenWordLength,
}

impl AiRuleLimit {
    /// Stable machine-readable code for logs, metrics and the future C-ABI status mapping.
    #[must_use]
    pub fn code(self) -> &'static str {
        match self {
            Self::InputBytes => "AI_RULE_LIMIT_INPUT_BYTES",
            Self::ForbiddenWordCount => "AI_RULE_LIMIT_FORBIDDEN_WORD_COUNT",
            Self::ForbiddenWordLength => "AI_RULE_LIMIT_FORBIDDEN_WORD_LENGTH",
        }
    }
}

/// Errors from compiling, loading or calling a plugin.
#[derive(Debug, thiserror::Error)]
pub enum PluginError {
    /// `.rls` text could not be assembled.
    #[error("assemble .rls: {0}")]
    Assemble(String),
    /// Hot-loaded plugins must declare `cap NONE`.
    #[error("hot-loaded plugins must be `cap NONE`, got capability mask {0:#x}")]
    CapabilityNotAllowed(u64),
    /// The plugin does not declare the AI rule export ABI.
    #[error("AI rule export {sym}: {reason}")]
    ExportSignature {
        /// Export symbol.
        sym: &'static str,
        /// What is wrong.
        reason: String,
    },
    /// Verification or AOT code generation failed (e.g. a `Loop` without `loop_bound`).
    #[error("verify/AOT: {0}")]
    Compile(String),
    /// I/O while staging the image (memfd or private-directory fallback).
    #[error("stage plugin image: {0}")]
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
    #[error("{code}: input of {len} bytes exceeds plugin limit of {max} bytes", code = AiRuleLimit::InputBytes.code())]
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

impl PluginError {
    /// `Some` when the request is valid for v3 but exceeds a v4 plugin limit. The host must
    /// then evaluate the request with the v3 core (`IntentClassifier` / `PolicyGate`).
    #[must_use]
    pub fn exceeded_limit(&self) -> Option<AiRuleLimit> {
        use crate::tables::TableError;
        match self {
            Self::InputTooLarge { .. } => Some(AiRuleLimit::InputBytes),
            Self::Table(TableError::TooManyForbiddenWords(_)) => {
                Some(AiRuleLimit::ForbiddenWordCount)
            }
            Self::Table(TableError::KeywordLength(_)) => Some(AiRuleLimit::ForbiddenWordLength),
            _ => None,
        }
    }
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
    /// Text → `RulProgram` (`assemble_rls`), done once per compile.
    pub assemble_ns: u64,
    /// O(N) static verification (from `AotCompileReport`).
    pub verify_ns: u64,
    /// Native code generation (from `AotCompileReport`).
    pub codegen_ns: u64,
    /// Verify + codegen, i.e. the AOT step (`AotCompileReport::total_compile_ns`).
    pub aot_ns: u64,
    /// Wall time from `.rls` text to ELF bytes (assemble + policy checks + verify + codegen).
    pub end_to_end_ns: u64,
}

/// A verified, compiled `cap NONE` plugin image. Only this module can create one, so every
/// image that reaches `dlopen` came out of the capability (and, for AI rules, ABI) checks.
#[derive(Debug, Clone)]
pub struct CompiledPlugin {
    elf: Vec<u8>,
    capability_mask: u64,
    timing: CompileTiming,
    ai_rule_abi: bool,
}

fn elapsed_ns(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX)
}

fn assemble(source: &str) -> Result<RulProgram, PluginError> {
    rul::transpiler::assemble_rls(source).map_err(|e| PluginError::Assemble(e.to_string()))
}

fn require_cap_none(program: &RulProgram) -> Result<(), PluginError> {
    if program.capability_mask != CAP_NONE {
        return Err(PluginError::CapabilityNotAllowed(program.capability_mask));
    }
    Ok(())
}

fn require_ai_rule_exports(program: &RulProgram) -> Result<(), PluginError> {
    let meta = program
        .decode_export_meta()
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    for want in &AI_RULE_EXPORTS {
        let bad = |reason: String| PluginError::ExportSignature {
            sym: want.sym,
            reason,
        };
        let got = meta
            .exports
            .iter()
            .find(|e| e.sym == want.sym)
            .ok_or_else(|| bad("not exported".to_owned()))?;
        let arity = usize::from(got.c_arity);
        let params = got.params.get(..arity).unwrap_or_default();
        if params != want.params || got.ret != want.ret {
            return Err(bad(format!(
                "declared params={params:?} ret={:?}, expected params={:?} ret={:?}",
                got.ret, want.params, want.ret
            )));
        }
    }
    Ok(())
}

/// AOT-compiles an already assembled and policy-checked program.
fn aot(
    program: &RulProgram,
    start: Instant,
    assemble_ns: u64,
    ai_rule_abi: bool,
) -> Result<CompiledPlugin, PluginError> {
    let (elf, report) = rul::aot::compile_shared_lib_elf64_bytes(program)
        .map_err(|e| PluginError::Compile(e.to_string()))?;
    Ok(CompiledPlugin {
        elf,
        capability_mask: program.capability_mask,
        timing: CompileTiming {
            assemble_ns,
            verify_ns: report.verify_ns,
            codegen_ns: report.codegen_ns,
            aot_ns: report.total_compile_ns,
            end_to_end_ns: elapsed_ns(start),
        },
        ai_rule_abi,
    })
}

/// Compiles any `cap NONE` shared-library `.rls` (crate-internal: test fixtures). Applies the
/// same capability policy as [`compile_ai_rule_plugin`]; the image has no callable exports
/// outside this crate.
///
/// # Errors
/// [`PluginError::Assemble`], [`PluginError::CapabilityNotAllowed`] or [`PluginError::Compile`].
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn compile_rls(source: &str) -> Result<CompiledPlugin, PluginError> {
    let start = Instant::now();
    let program = assemble(source)?;
    let assemble_ns = elapsed_ns(start);
    require_cap_none(&program)?;
    aot(&program, start, assemble_ns, false)
}

/// Unit-test-only path that skips the capability policy, to prove that trap 75 (which needs
/// `cap DIVERGE`) is still contained. Not compiled into the library.
#[cfg(test)]
pub(crate) fn compile_rls_without_cap_policy(source: &str) -> Result<CompiledPlugin, PluginError> {
    let start = Instant::now();
    let program = assemble(source)?;
    let assemble_ns = elapsed_ns(start);
    aot(&program, start, assemble_ns, false)
}

/// Compiles an AI rule plugin: assembles once, rejects anything but `cap NONE` before
/// verification (so a plugin can never reach syscalls, FFI, threads or unbounded loops /
/// recursion), checks that it declares the AI rule export ABI, then verifies and generates code.
///
/// # Errors
/// [`PluginError::Assemble`], [`PluginError::CapabilityNotAllowed`],
/// [`PluginError::ExportSignature`] or [`PluginError::Compile`].
pub fn compile_ai_rule_plugin(source: &str) -> Result<CompiledPlugin, PluginError> {
    let start = Instant::now();
    let program = assemble(source)?;
    let assemble_ns = elapsed_ns(start);
    require_cap_none(&program)?;
    require_ai_rule_exports(&program)?;
    aot(&program, start, assemble_ns, true)
}

/// Where a loaded image lives.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageBacking {
    /// Anonymous sealed `memfd` (`/memfd:rul-plugin`), never on a filesystem.
    Memfd,
    /// Fallback: random file in a fresh 0700 `mkdtemp` directory, removed after `dlopen`.
    PrivateDir,
}

impl CompiledPlugin {
    /// Compile timing for this image.
    #[must_use]
    pub fn timing(&self) -> CompileTiming {
        self.timing
    }

    /// Declared capability mask (always `0` = `cap NONE` outside unit tests).
    #[must_use]
    pub fn capability_mask(&self) -> u64 {
        self.capability_mask
    }

    /// Size of the shared object in bytes.
    #[must_use]
    pub fn image_len(&self) -> usize {
        self.elf.len()
    }

    /// Loads the image from a sealed `memfd`. If the kernel cannot provide an executable memfd,
    /// falls back to a private `mkdtemp` directory under [`std::env::temp_dir`]. Nothing is left
    /// on disk either way.
    ///
    /// # Errors
    /// [`PluginError::Load`] / [`PluginError::Io`] or [`PluginError::UnsupportedHost`].
    pub fn load(&self) -> Result<LoadedPlugin, PluginError> {
        self.load_with_fallback_base(&std::env::temp_dir())
    }

    /// Like [`CompiledPlugin::load`], with the parent directory of the private fallback
    /// directory chosen by the host (e.g. an app data directory when `/tmp` is `noexec`).
    ///
    /// # Errors
    /// See [`CompiledPlugin::load`].
    pub fn load_with_fallback_base(
        &self,
        fallback_base: &Path,
    ) -> Result<LoadedPlugin, PluginError> {
        #[cfg(target_os = "linux")]
        {
            match stage::load_memfd(&self.elf) {
                Ok((lib, fd)) => Ok(self.loaded(lib, Some(fd), ImageBacking::Memfd)),
                Err(memfd_err) => match stage::load_private_dir(&self.elf, fallback_base) {
                    Ok(lib) => Ok(self.loaded(lib, None, ImageBacking::PrivateDir)),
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
    /// See [`CompiledPlugin::load`].
    pub fn load_from_private_dir(&self, base: &Path) -> Result<LoadedPlugin, PluginError> {
        #[cfg(target_os = "linux")]
        {
            let lib = stage::load_private_dir(&self.elf, base)?;
            Ok(self.loaded(lib, None, ImageBacking::PrivateDir))
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = base;
            Err(PluginError::UnsupportedHost)
        }
    }

    #[cfg(target_os = "linux")]
    fn loaded(
        &self,
        lib: libloading::Library,
        image_fd: Option<std::os::fd::OwnedFd>,
        backing: ImageBacking,
    ) -> LoadedPlugin {
        LoadedPlugin {
            lib,
            _image_fd: image_fd,
            backing,
            ai_rule_abi: self.ai_rule_abi,
        }
    }
}

/// Image staging: sealed memfd, or a private `mkdtemp` directory.
#[cfg(target_os = "linux")]
pub(crate) mod stage {
    use std::ffi::{CStr, OsString};
    use std::fs::{File, OpenOptions};
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::{Path, PathBuf};

    use super::PluginError;

    const MEMFD_NAME: &CStr = c"rul-plugin";

    fn dlopen(path: &Path) -> Result<libloading::Library, PluginError> {
        // SAFETY: the image was produced by the Rul AOT backend from a verified `cap NONE`
        // program; its ELF has no DT_NEEDED, no INIT / INIT_ARRAY / constructors, so loading
        // runs no plugin code and pulls in no other library.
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
    /// `dlopen`s it through `/proc/self/fd/N`. The descriptor is closed afterwards; the
    /// mapping keeps the memory alive until `dlclose`.
    ///
    /// Returns the descriptor too: it must stay open while the library is loaded. glibc
    /// identifies loaded objects by path, so if the fd were closed, the next memfd would reuse
    /// the number, `dlopen("/proc/self/fd/N")` would match the still-loaded image by name and
    /// hand back the *previous* plugin instead of mapping the new one.
    pub(crate) fn load_memfd(elf: &[u8]) -> Result<(libloading::Library, OwnedFd), PluginError> {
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
    #[derive(Debug)]
    pub(crate) struct PrivateDir(PathBuf);

    impl PrivateDir {
        pub(crate) fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for PrivateDir {
        fn drop(&mut self) {
            // Best effort: the directory only ever holds the image, which is removed first.
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    pub(crate) fn make_private_dir(base: &Path) -> std::io::Result<PrivateDir> {
        let mut template = base.join("rul-plugin-XXXXXX").into_os_string().into_vec();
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

    /// 24 hex chars from the kernel CSPRNG (falls back to the std per-process random hasher
    /// keys; the directory name is already unpredictable and private).
    pub(crate) fn random_name() -> String {
        let mut bytes = [0_u8; 12];
        // SAFETY: `bytes` is a valid writable buffer of `bytes.len()` bytes.
        let n = unsafe { libc::getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
        if usize::try_from(n).ok() != Some(bytes.len()) {
            use std::hash::{BuildHasher, Hasher};
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_usize(bytes.as_ptr() as usize);
            let a = h.finish().to_le_bytes();
            for (dst, src) in bytes.iter_mut().zip(a) {
                *dst = src;
            }
        }
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Creates `dir/name` with `O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`, mode 0600. Fails
    /// with `AlreadyExists` (or `ELOOP`) instead of following or truncating anything that is
    /// already there, symlinks included.
    pub(crate) fn create_image_file(dir: &Path, name: &str) -> std::io::Result<(PathBuf, File)> {
        let path = dir.join(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&path)?;
        Ok((path, file))
    }

    pub(crate) fn load_private_dir(
        elf: &[u8],
        base: &Path,
    ) -> Result<libloading::Library, PluginError> {
        let dir = make_private_dir(base)?;
        let name = format!("{}.so", random_name());
        let (path, mut file) = create_image_file(dir.path(), &name)?;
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

    /// `true` if `path` (as seen in `/proc/self/maps`) is one of our memfd images.
    #[cfg(test)]
    pub(crate) fn is_memfd_mapping(line: &str) -> bool {
        line.contains(&format!(
            "/memfd:{}",
            String::from_utf8_lossy(MEMFD_NAME.to_bytes())
        ))
    }

    #[cfg(test)]
    pub(crate) fn os(p: &Path) -> &[u8] {
        use std::os::unix::ffi::OsStrExt;
        p.as_os_str().as_bytes()
    }
}

/// `{ const void* ptr; size_t byte_len; }` — caller-owned read-only buffer.
#[repr(C)]
struct RulSlice {
    ptr: *const c_void,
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

type FnClassify = unsafe extern "C" fn(*const RulSlice) -> RulAbiResult;
type FnPolicy = unsafe extern "C" fn(
    *const RulSlice,
    *const RulSlice,
    *const RulSlice,
    f64,
    f64,
) -> RulAbiResult;

/// A loaded plugin image. The only public calls are the two AI rule exports, each through a
/// fixed signature that [`compile_ai_rule_plugin`] verified against the plugin's declaration.
#[derive(Debug)]
pub struct LoadedPlugin {
    // Field order is drop order: `dlclose` first, then the memfd is closed, so its fd number
    // cannot be reused while glibc still knows the image as `/proc/self/fd/N`.
    lib: libloading::Library,
    #[cfg(target_os = "linux")]
    _image_fd: Option<std::os::fd::OwnedFd>,
    backing: ImageBacking,
    ai_rule_abi: bool,
}

impl LoadedPlugin {
    /// How the image was staged for `dlopen`.
    #[must_use]
    pub fn backing(&self) -> ImageBacking {
        self.backing
    }

    /// # Safety
    /// `T` must be the `extern "C"` fn type matching the export's declared RLFX signature,
    /// and the returned pointer must not outlive `self`.
    unsafe fn symbol<T: Copy>(&self, sym: &str) -> Result<T, PluginError> {
        let mut name = Vec::with_capacity(sym.len() + 1);
        name.extend_from_slice(sym.as_bytes());
        name.push(0);
        // SAFETY: forwarded to the caller (signature match, lifetime bounded by `&self`).
        let s = unsafe { self.lib.get::<T>(&name) };
        s.map(|s| *s).map_err(|e| PluginError::Load(e.to_string()))
    }

    fn require_ai_rule_abi(&self, sym: &'static str) -> Result<(), PluginError> {
        if self.ai_rule_abi {
            return Ok(());
        }
        Err(PluginError::ExportSignature {
            sym,
            reason: "image was not compiled with compile_ai_rule_plugin".to_owned(),
        })
    }

    /// Calls `rul_ai_classify_intent(buf_ro text) -> i64`.
    ///
    /// # Errors
    /// [`PluginError::ExportSignature`] if the image was not built by
    /// [`compile_ai_rule_plugin`], [`PluginError::Load`] if the symbol is missing.
    pub fn classify_intent(&self, text: &[u8]) -> Result<RulAbiResult, PluginError> {
        self.require_ai_rule_abi(SYM_CLASSIFY)?;
        // SAFETY: `ai_rule_abi` proves the plugin declares exactly `params=buf_ro ret=i64`
        // for this symbol (checked in `require_ai_rule_exports` before codegen).
        let f: FnClassify = unsafe { self.symbol(SYM_CLASSIFY)? };
        let s = slice_of(text);
        // SAFETY: matching signature; `s` describes `text`, which outlives the call, and the
        // export prologue validates its length.
        Ok(unsafe { f(&s) })
    }

    /// Calls `rul_ai_policy_decide(buf_ro lower, buf_ro unaccented, buf_ro ctx, f64, f64) -> i64`.
    ///
    /// # Errors
    /// See [`LoadedPlugin::classify_intent`].
    pub fn policy_decide(
        &self,
        lower: &[u8],
        unaccented: &[u8],
        ctx: &[i64],
        confidence: f64,
        min_confidence: f64,
    ) -> Result<RulAbiResult, PluginError> {
        self.require_ai_rule_abi(SYM_POLICY)?;
        // SAFETY: `ai_rule_abi` proves the declared signature is
        // `params=buf_ro,buf_ro,buf_ro,f64,f64 ret=i64`.
        let f: FnPolicy = unsafe { self.symbol(SYM_POLICY)? };
        let (sa, sb, sc) = (slice_of(lower), slice_of(unaccented), slice_of(ctx));
        // SAFETY: matching signature; the slices describe borrowed buffers that outlive the
        // call and the prologue validates every length.
        Ok(unsafe { f(&sa, &sb, &sc, confidence, min_confidence) })
    }
}

/// Unit-test-only generic callers for the faulty fixture exports.
#[cfg(test)]
impl LoadedPlugin {
    /// # Safety
    /// `sym` must be declared `params=i64`.
    pub(crate) unsafe fn call_i64(&self, sym: &str, a: i64) -> Result<RulAbiResult, PluginError> {
        let f: unsafe extern "C" fn(i64) -> RulAbiResult = unsafe { self.symbol(sym)? };
        Ok(unsafe { f(a) })
    }

    /// # Safety
    /// `sym` must be declared `params=i64,i64`.
    pub(crate) unsafe fn call_i64_i64(
        &self,
        sym: &str,
        a: i64,
        b: i64,
    ) -> Result<RulAbiResult, PluginError> {
        let f: unsafe extern "C" fn(i64, i64) -> RulAbiResult = unsafe { self.symbol(sym)? };
        Ok(unsafe { f(a, b) })
    }

    /// # Safety
    /// `sym` must be declared `params=f64`.
    pub(crate) unsafe fn call_f64(&self, sym: &str, x: f64) -> Result<RulAbiResult, PluginError> {
        let f: unsafe extern "C" fn(f64) -> RulAbiResult = unsafe { self.symbol(sym)? };
        Ok(unsafe { f(x) })
    }

    /// # Safety
    /// `sym` must be declared `params=buf_ro(slot),i64`.
    pub(crate) unsafe fn call_buf_ro_i64(
        &self,
        sym: &str,
        buf: &[u8],
        a: i64,
    ) -> Result<RulAbiResult, PluginError> {
        let f: unsafe extern "C" fn(*const RulSlice, i64) -> RulAbiResult =
            unsafe { self.symbol(sym)? };
        let s = slice_of(buf);
        Ok(unsafe { f(&s, a) })
    }

    /// # Safety
    /// `sym` must be declared `params=buf_mut(slot)` over an `i64` region.
    pub(crate) unsafe fn call_buf_mut_i64(
        &self,
        sym: &str,
        buf: &mut [i64],
    ) -> Result<RulAbiResult, PluginError> {
        #[repr(C)]
        struct RulSliceMut {
            ptr: *mut c_void,
            byte_len: usize,
        }
        let f: unsafe extern "C" fn(*mut RulSliceMut) -> RulAbiResult =
            unsafe { self.symbol(sym)? };
        let mut s = RulSliceMut {
            ptr: if buf.is_empty() {
                std::ptr::null_mut()
            } else {
                buf.as_mut_ptr().cast()
            },
            byte_len: std::mem::size_of_val(buf),
        };
        Ok(unsafe { f(&mut s) })
    }
}

#[cfg(test)]
#[path = "plugin_tests.rs"]
mod tests;
