//! Cross-OS loader for Rul Section 5d (`RLFX` v1) shared libraries: `dlopen`/`dlsym`/`dlclose` on
//! Unix, `LoadLibraryW`/`GetProcAddress`/`FreeLibrary` on Windows, behind a safe RAII handle.
//!
//! This is the only crate in RustSale v4 that contains `unsafe` (the NSH module crate is
//! `#![forbid(unsafe_code)]`). Every `unsafe` block carries a `// SAFETY:` comment. The C contract
//! lives in `rul-core/abi/rustsale_core.h`.
//!
//! What it guarantees: a Rul trap (`status` 70..=76) or an ABI argument error (`status < 0`) comes
//! back as data in [`AbiResult`]; it never unwinds or terminates the host process.
//!
//! # The public surface is closed
//! Outside this crate there is no way to call a symbol by name or with a signature of the caller's
//! choosing: [`CoreLib`], [`ProbeLib`] and [`AiRulePlugin`] resolve a fixed list of exports at load
//! time, each paired with its C signature in this crate, and expose one typed method per export.
//! The generic loader is private. These doctests pin the boundary; each must fail to compile, from a crate that forbids
//! `unsafe` itself.
//!
//! Arbitrary symbol, arbitrary pointer-sized argument (the shape of the QA reproduction that
//! segfaulted the previous API: `lib.call_i64("rustsale_core_buf_echo", 0x10)`):
//!
//! ```compile_fail
//! #![forbid(unsafe_code)]
//! fn go(lib: &abi_bridge::CoreLib) {
//!     let _ = lib.call_i64("rustsale_core_buf_echo", 0x10);
//! }
//! ```
//!
//! The raw loader type is not nameable:
//!
//! ```compile_fail
//! #![forbid(unsafe_code)]
//! fn go(path: &std::path::Path) {
//!     let _ = abi_bridge::RulLib::open(path);
//! }
//! ```
//!
//! A typed method cannot be given a raw pointer in place of a slice:
//!
//! ```compile_fail
//! #![forbid(unsafe_code)]
//! fn go(lib: &abi_bridge::CoreLib) {
//!     let _ = lib.buf_echo(0x10 as *const u8, &mut [0_u8; 4]);
//! }
//! ```
//!
//! The shipped core handle has no trap probes (they live only in the test-only [`ProbeLib`]):
//!
//! ```compile_fail
//! #![forbid(unsafe_code)]
//! fn go(lib: &abi_bridge::CoreLib) {
//!     let _ = lib.probe_trap_div(1, 0);
//! }
//! ```
//!
//! An AI rule plugin has only its two typed calls:
//!
//! ```compile_fail
//! #![forbid(unsafe_code)]
//! fn go(p: &abi_bridge::AiRulePlugin) {
//!     let _ = p.call_i64("rul_ai_classify_intent", 0x10);
//! }
//! ```
//!
//! Positive control: the typed API compiles from a `forbid(unsafe_code)` crate.
//!
//! ```
//! #![forbid(unsafe_code)]
//! fn go(lib: &abi_bridge::CoreLib) -> Result<(), abi_bridge::BridgeError> {
//!     let mut out = [0_u8; 4];
//!     let _ = lib.buf_echo(b"abc", &mut out)?;
//!     let _ = lib.ping(1);
//!     Ok(())
//! }
//! fn ai(p: &abi_bridge::AiRulePlugin) -> Result<(), abi_bridge::BridgeError> {
//!     let _ = p.classify_intent(b"xin chao")?;
//!     let _ = p.policy_decide(b"a", b"a", &[0_i64; 8], 0.9, 0.75)?;
//!     Ok(())
//! }
//! ```

use std::ffi::{CString, c_void};
use std::fmt;
use std::path::{Path, PathBuf};

/// Status of a call that ran to completion.
pub const RUL_ABI_OK: i32 = 0;
/// Lowest fail-closed Rul ISA trap status (`ContractAssertionFailed`).
pub const RUL_TRAP_MIN: i32 = 70;
/// Highest fail-closed Rul ISA trap status (`IndirectCallOutOfBounds`).
pub const RUL_TRAP_MAX: i32 = 76;

/// Read-only slice descriptor; layout of C `rul_slice_t`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct RulSlice {
    ptr: *const c_void,
    byte_len: usize,
}

/// Mutable slice descriptor; layout of C `rul_slice_mut_t`.
#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct RulSliceMut {
    ptr: *mut c_void,
    byte_len: usize,
}

/// The 16-byte envelope every export returns; layout of C `rul_abi_result_t`.
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AbiResult {
    /// `0` ok, `70..=76` isolated Rul trap, `< 0` ABI argument error.
    pub status: i32,
    /// Always `0`.
    pub reserved: u32,
    /// `i64` or `f64` bit pattern; `0` when `status != 0`.
    pub bits: u64,
}

/// What a finished call means, with the three failure classes kept apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// The call ran; the payload is the returned `i64`.
    Value(i64),
    /// The Rul function trapped (`70..=76`) and was isolated; the host is unaffected.
    Trap(i32),
    /// The ABI prologue rejected the arguments (`status < 0`) before running any Rul code.
    AbiError(i32),
}

impl AbiResult {
    /// Classifies the result. A status outside `0`, `70..=76` and `< 0` is reported as an ABI
    /// error so an unexpected value never reads as success.
    #[must_use]
    pub const fn outcome(self) -> Outcome {
        match self.status {
            RUL_ABI_OK => Outcome::Value(self.bits.cast_signed()),
            RUL_TRAP_MIN..=RUL_TRAP_MAX => Outcome::Trap(self.status),
            other => Outcome::AbiError(other),
        }
    }

    /// `bits` as an IEEE-754 `f64` (meaningful for `ret=f64` exports when `status == 0`).
    #[must_use]
    pub const fn as_f64(self) -> f64 {
        f64::from_bits(self.bits)
    }
}

/// Why the bridge could not make a call (not the same as a trap: a trap is an [`Outcome`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeError {
    /// The library could not be opened.
    Open {
        /// Library path.
        path: PathBuf,
        /// Loader diagnostic.
        reason: String,
    },
    /// The symbol is not exported by the library.
    Symbol {
        /// Symbol name.
        name: String,
        /// Loader diagnostic.
        reason: String,
    },
    /// The path or symbol contains an interior NUL byte.
    InvalidName(String),
    /// A buffer is longer than the ABI accepts (`isize::MAX` bytes).
    BufferTooLarge,
    /// The library reports an ABI version this host does not speak.
    AbiVersion {
        /// What `rustsale_core_abi_version` returned (or the trap status if it trapped).
        found: i64,
    },
    /// An AI rule plugin image was refused before loading, or could not be staged.
    Image(String),
    /// Hot-loading plugin images is not implemented on this OS (Linux only).
    UnsupportedHost,
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open { path, reason } => write!(f, "cannot open {}: {reason}", path.display()),
            Self::Symbol { name, reason } => write!(f, "cannot resolve `{name}`: {reason}"),
            Self::InvalidName(name) => write!(f, "name contains an interior NUL: {name:?}"),
            Self::BufferTooLarge => f.write_str("buffer is too large for the C ABI"),
            Self::AbiVersion { found } => write!(
                f,
                "rustsale_core ABI version {found} is not supported (host speaks {SUPPORTED_ABI_VERSION})"
            ),
            Self::Image(reason) => write!(f, "plugin image refused: {reason}"),
            Self::UnsupportedHost => {
                f.write_str("plugin images can only be hot-loaded on Linux in this build")
            }
        }
    }
}

impl std::error::Error for BridgeError {}

#[cfg(unix)]
mod os {
    use std::ffi::{CStr, CString, c_char, c_int, c_void};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    const RTLD_NOW: c_int = 2;
    #[cfg(target_os = "macos")]
    const RTLD_LOCAL: c_int = 4;
    #[cfg(not(target_os = "macos"))]
    const RTLD_LOCAL: c_int = 0;

    unsafe extern "C" {
        fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
        fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
        fn dlclose(handle: *mut c_void) -> c_int;
        fn dlerror() -> *const c_char;
    }

    fn last_error() -> String {
        // SAFETY: `dlerror` takes no arguments and returns NULL or a pointer to a NUL-terminated
        // string owned by the loader and valid until the next loader call on this thread.
        let err = unsafe { dlerror() };
        if err.is_null() {
            "unknown dynamic loader error".to_owned()
        } else {
            // SAFETY: `err` is non-null and NUL-terminated (see above); it is copied immediately.
            unsafe { CStr::from_ptr(err) }
                .to_string_lossy()
                .into_owned()
        }
    }

    pub fn open(path: &Path) -> Result<*mut c_void, String> {
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| "path contains an interior NUL".to_owned())?;
        // SAFETY: `c_path` is a valid NUL-terminated string that outlives the call; the flags are
        // valid POSIX `dlopen` flags.
        let handle = unsafe { dlopen(c_path.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
        if handle.is_null() {
            Err(last_error())
        } else {
            Ok(handle)
        }
    }

    pub fn symbol(handle: *mut c_void, name: &CString) -> Result<*mut c_void, String> {
        // SAFETY: `handle` came from a successful `dlopen` and is still open (the owner closes it
        // only in `Drop`); `name` is a valid NUL-terminated string.
        let ptr = unsafe { dlsym(handle, name.as_ptr()) };
        if ptr.is_null() {
            Err(last_error())
        } else {
            Ok(ptr)
        }
    }

    pub fn close(handle: *mut c_void) {
        // SAFETY: `handle` came from a successful `dlopen` and the owner calls this exactly once,
        // from `Drop`.
        let _ = unsafe { dlclose(handle) };
    }
}

#[cfg(windows)]
mod os {
    use std::ffi::{CString, c_char, c_void};
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryW(file_name: *const u16) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
        fn FreeLibrary(module: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    fn last_error() -> String {
        // SAFETY: `GetLastError` has no preconditions.
        let code = unsafe { GetLastError() };
        format!("Win32 error {code}")
    }

    pub fn open(path: &Path) -> Result<*mut c_void, String> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        if wide.contains(&0) {
            return Err("path contains an interior NUL".to_owned());
        }
        wide.push(0);
        // SAFETY: `wide` is a NUL-terminated UTF-16 buffer that outlives the call.
        let handle = unsafe { LoadLibraryW(wide.as_ptr()) };
        if handle.is_null() {
            Err(last_error())
        } else {
            Ok(handle)
        }
    }

    pub fn symbol(handle: *mut c_void, name: &CString) -> Result<*mut c_void, String> {
        // SAFETY: `handle` is a live `HMODULE` from `LoadLibraryW`; `name` is NUL-terminated.
        let ptr = unsafe { GetProcAddress(handle, name.as_ptr()) };
        if ptr.is_null() {
            Err(last_error())
        } else {
            Ok(ptr)
        }
    }

    pub fn close(handle: *mut c_void) {
        // SAFETY: `handle` came from `LoadLibraryW` and the owner calls this exactly once.
        let _ = unsafe { FreeLibrary(handle) };
    }
}

/// Descriptor for a caller buffer longer than `isize::MAX` cannot exist in Rust, but the check
/// keeps the conversion total instead of assuming it.
const fn fits_abi(len: usize) -> bool {
    len <= isize::MAX.unsigned_abs()
}

/// A dynamically loaded library. Private: the public handles ([`CoreLib`], [`ProbeLib`]) pin the
/// symbol names and C signatures, so no safe caller can pair a symbol with a wrong signature.
struct Library {
    handle: *mut c_void,
    path: PathBuf,
}

// SAFETY: the handle is an opaque loader token with no thread affinity; `dlclose`/`FreeLibrary`
// may run on any thread. The type is deliberately not `Sync` (one caller at a time per handle).
unsafe impl Send for Library {}

impl Library {
    fn open(path: &Path) -> Result<Self, BridgeError> {
        refuse_writable_by_others(path)?;
        Self::open_staged(path)
    }

    /// Opens an image this crate staged itself (a sealed memfd under `/proc/self/fd/N`, whose mode
    /// bits say nothing about who can change it), skipping the file-permission check.
    fn open_staged(path: &Path) -> Result<Self, BridgeError> {
        let handle = os::open(path).map_err(|reason| BridgeError::Open {
            path: path.to_path_buf(),
            reason,
        })?;
        Ok(Self {
            handle,
            path: path.to_path_buf(),
        })
    }

    /// Resolves `name` as a function pointer of type `F`.
    ///
    /// # Safety
    /// `F` must be an `extern "C"` function-pointer type whose signature is the one the C header
    /// (`rustsale_core.h`) declares for the export `name`.
    unsafe fn function<F: Copy>(&self, name: &'static str) -> Result<F, BridgeError> {
        if size_of::<F>() != size_of::<*mut c_void>() {
            return Err(BridgeError::Symbol {
                name: name.to_owned(),
                reason: "not a function pointer type".to_owned(),
            });
        }
        let c_name = CString::new(name).map_err(|_| BridgeError::InvalidName(name.to_owned()))?;
        let raw = os::symbol(self.handle, &c_name).map_err(|reason| BridgeError::Symbol {
            name: name.to_owned(),
            reason,
        })?;
        // SAFETY: `F` is pointer-sized (checked above) and, by this function's contract, is the
        // `extern "C"` signature of the export; `raw` is a non-null code address inside a library
        // that `self` keeps open for as long as the returned pointer is used by `CoreLib`/`ProbeLib`.
        Ok(unsafe { std::mem::transmute_copy::<*mut c_void, F>(&raw) })
    }
}

impl Drop for Library {
    fn drop(&mut self) {
        os::close(self.handle);
        self.handle = std::ptr::null_mut();
    }
}

/// Refuses a library file that another user could have replaced: on Unix a regular file that is
/// group- or world-writable is rejected before `dlopen` runs its constructors. No-op elsewhere.
#[cfg(unix)]
fn refuse_writable_by_others(path: &Path) -> Result<(), BridgeError> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::metadata(path).map_err(|e| BridgeError::Open {
        path: path.to_path_buf(),
        reason: e.to_string(),
    })?;
    if !meta.is_file() || meta.permissions().mode() & 0o022 != 0 {
        return Err(BridgeError::Open {
            path: path.to_path_buf(),
            reason: "not a regular file, or writable by group/others".to_owned(),
        });
    }
    Ok(())
}

#[cfg(not(unix))]
fn refuse_writable_by_others(_path: &Path) -> Result<(), BridgeError> {
    Ok(())
}

/// Resolves one export of `$lib` as a pointer of type `$ty`. The type alias and the symbol constant
/// are declared together (here and in `plugin.rs`), the only places a name is paired with a C
/// signature.
macro_rules! export {
    ($lib:expr, $ty:ty, $name:expr) => {
        // SAFETY: `$ty` is the `extern "C"` signature that `rustsale_core.h` declares for `$name`;
        // the pairing exists only in the constants and aliases of this crate.
        unsafe { $lib.function::<$ty>($name)? }
    };
}
pub(crate) use export;

pub mod plugin;
pub use plugin::{AiRulePlugin, ImageBacking};

mod db;
pub use db::{
    CloseFn, DB_BUF_MAX, DbLib, DbPool, DbReply, DbRoute, InitFn, PoolError, PoolRole,
    default_db_lib_name,
};

type FnVoid = extern "C" fn() -> AbiResult;
type FnI64 = extern "C" fn(i64) -> AbiResult;
type FnI64I64 = extern "C" fn(i64, i64) -> AbiResult;
type FnF64 = extern "C" fn(f64) -> AbiResult;
type FnBufI64 = extern "C" fn(*const RulSlice, i64) -> AbiResult;
type FnBufBuf = extern "C" fn(*const RulSlice, *mut RulSliceMut) -> AbiResult;

/// Exports of `librustsale_core` this crate calls: names are pinned here, next to their signatures.
const SYM_ABI_VERSION: &str = "rustsale_core_abi_version";
const SYM_PING: &str = "rustsale_core_ping";
const SYM_BUF_ECHO: &str = "rustsale_core_buf_echo";
const SYM_CONV_UTIL: &str = "rustsale_conv_util";
const SYM_CONV_NORMALIZE: &str = "rustsale_conv_normalize";
/// Exports of the test-only `librustsale_probe` (never in the shipped core, Alice M3 on #137).
const SYM_TRAP_DIV: &str = "rustsale_probe_trap_div";
const SYM_TRAP_OOB: &str = "rustsale_probe_trap_oob";
const SYM_TRAP_CAST: &str = "rustsale_probe_trap_cast";
const SYM_TRAP_ASSERT: &str = "rustsale_probe_trap_assert";
const SYM_TRAP_STACK: &str = "rustsale_probe_trap_stack";
const SYM_TRAP_INDIRECT: &str = "rustsale_probe_trap_indirect";
const SYM_TRAP_REGION: &str = "rustsale_probe_trap_region";

/// The version `rustsale_core_abi_version` must report (`RUSTSALE_CORE_ABI_VERSION` in the header).
pub const SUPPORTED_ABI_VERSION: i64 = 1;

/// A loaded `librustsale_core`. Every export has its own typed method; the library is closed on
/// drop, exactly once.
///
/// `Send` but not `Sync`: the C contract forbids concurrent calls on one handle, so callers
/// serialize them (typically with a `Mutex`).
pub struct CoreLib {
    abi_version: FnVoid,
    ping: FnI64,
    buf_echo: FnBufBuf,
    conv_util: FnBufBuf,
    conv_normalize: FnBufBuf,
    // Declared last: dropped last, so the code the pointers above refer to outlives them.
    lib: Library,
}

impl fmt::Debug for CoreLib {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CoreLib")
            .field("path", &self.lib.path)
            .finish()
    }
}

impl CoreLib {
    /// Opens `librustsale_core`, resolves every export with its pinned signature and refuses a
    /// library that reports another ABI version.
    ///
    /// Opening runs the library's load-time code, so `path` must come from the host's own
    /// configuration (a packaged location), never from request data. Unix: the file must be
    /// a regular file that group/others cannot write.
    ///
    /// # Errors
    /// [`BridgeError::Open`] when the loader refuses the file, [`BridgeError::Symbol`] when an
    /// export is missing, [`BridgeError::AbiVersion`] for a library of another ABI version.
    pub fn open(path: &Path) -> Result<Self, BridgeError> {
        let lib = Library::open(path)?;
        let this = Self {
            abi_version: export!(lib, FnVoid, SYM_ABI_VERSION),
            ping: export!(lib, FnI64, SYM_PING),
            buf_echo: export!(lib, FnBufBuf, SYM_BUF_ECHO),
            conv_util: export!(lib, FnBufBuf, SYM_CONV_UTIL),
            conv_normalize: export!(lib, FnBufBuf, SYM_CONV_NORMALIZE),
            lib,
        };
        match this.abi_version().outcome() {
            Outcome::Value(SUPPORTED_ABI_VERSION) => Ok(this),
            Outcome::Value(found) => Err(BridgeError::AbiVersion { found }),
            Outcome::Trap(status) | Outcome::AbiError(status) => Err(BridgeError::AbiVersion {
                found: i64::from(status),
            }),
        }
    }

    /// The path this library was opened from.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.lib.path
    }

    /// `rustsale_core_abi_version()`.
    #[must_use]
    pub fn abi_version(&self) -> AbiResult {
        (self.abi_version)()
    }

    /// `rustsale_core_ping(token)`: returns `token * 2 + 1`.
    #[must_use]
    pub fn ping(&self, token: i64) -> AbiResult {
        (self.ping)(token)
    }

    /// `rustsale_core_buf_echo(in, out)`: copies `min(in, out)` bytes and returns the count.
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe.
    pub fn buf_echo(&self, input: &[u8], output: &mut [u8]) -> Result<AbiResult, BridgeError> {
        let s_in = ro_slice(input)?;
        let mut s_out = mut_slice(output)?;
        // No unsafe here: `s_in`/`s_out` describe two Rust slices (`&[u8]`, `&mut [u8]`) borrowed for
        // the whole call, so the descriptors are valid and the writes stay inside `output`.
        Ok((self.buf_echo)(&raw const s_in, &raw mut s_out))
    }

    /// `rustsale_conv_util(req, out)`: conversation helpers (`docs/v4/CONVERSATIONS.md`). Returns the
    /// bytes written, or a negative `RUSTSALE_E_*` code with status 0 (`-102` = `out` too small).
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe.
    pub fn conv_util(&self, request: &[u8], output: &mut [u8]) -> Result<AbiResult, BridgeError> {
        let s_in = ro_slice(request)?;
        let mut s_out = mut_slice(output)?;
        // Same shape as `buf_echo`: two borrowed Rust slices, valid for the whole call.
        Ok((self.conv_util)(&raw const s_in, &raw mut s_out))
    }

    /// `rustsale_conv_normalize(raw, out)`: one raw channel event or one Messenger batch to unified
    /// messages. Same return convention as [`CoreLib::conv_util`].
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe.
    pub fn conv_normalize(
        &self,
        request: &[u8],
        output: &mut [u8],
    ) -> Result<AbiResult, BridgeError> {
        let s_in = ro_slice(request)?;
        let mut s_out = mut_slice(output)?;
        Ok((self.conv_normalize)(&raw const s_in, &raw mut s_out))
    }
}

/// A loaded test-only `librustsale_probe` (never shipped): one probe per Rul trap 70..=76. The
/// shipped `librustsale_core` exports none of them (Alice M3 on #137), so release builds cannot
/// reach a probe at all.
pub struct ProbeLib {
    trap_assert: FnF64,
    trap_oob: FnBufI64,
    trap_div: FnI64I64,
    trap_cast: FnF64,
    trap_stack: FnI64,
    trap_indirect: FnI64,
    trap_region: FnI64,
    lib: Library,
}

impl fmt::Debug for ProbeLib {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ProbeLib")
            .field("path", &self.lib.path)
            .finish()
    }
}

impl ProbeLib {
    /// Opens `librustsale_probe` and resolves its seven exports.
    ///
    /// # Errors
    /// [`BridgeError::Open`] / [`BridgeError::Symbol`], as for [`CoreLib::open`].
    pub fn open(path: &Path) -> Result<Self, BridgeError> {
        let lib = Library::open(path)?;
        Ok(Self {
            trap_assert: export!(lib, FnF64, SYM_TRAP_ASSERT),
            trap_oob: export!(lib, FnBufI64, SYM_TRAP_OOB),
            trap_div: export!(lib, FnI64I64, SYM_TRAP_DIV),
            trap_cast: export!(lib, FnF64, SYM_TRAP_CAST),
            trap_stack: export!(lib, FnI64, SYM_TRAP_STACK),
            trap_indirect: export!(lib, FnI64, SYM_TRAP_INDIRECT),
            trap_region: export!(lib, FnI64, SYM_TRAP_REGION),
            lib,
        })
    }

    /// `rustsale_probe_trap_assert(x)`: NaN or infinity traps with 70.
    #[must_use]
    pub fn trap_assert(&self, x: f64) -> AbiResult {
        (self.trap_assert)(x)
    }

    /// `rustsale_probe_trap_oob(in, idx)`: `idx >= len` traps with 71.
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe.
    pub fn trap_oob(&self, input: &[u8], idx: i64) -> Result<AbiResult, BridgeError> {
        let s_in = ro_slice(input)?;
        Ok((self.trap_oob)(&raw const s_in, idx))
    }

    /// `rustsale_probe_trap_div(a, b)`: `b == 0` traps with 72.
    #[must_use]
    pub fn trap_div(&self, a: i64, b: i64) -> AbiResult {
        (self.trap_div)(a, b)
    }

    /// `rustsale_probe_trap_cast(x)`: NaN or out-of-range traps with 73.
    #[must_use]
    pub fn trap_cast(&self, x: f64) -> AbiResult {
        (self.trap_cast)(x)
    }

    /// `rustsale_probe_trap_stack(n)`: unbounded recursion, traps with 75.
    #[must_use]
    pub fn trap_stack(&self, n: i64) -> AbiResult {
        (self.trap_stack)(n)
    }

    /// `rustsale_probe_trap_indirect(idx)`: `idx` outside the one-entry call table traps with 76.
    #[must_use]
    pub fn trap_indirect(&self, idx: i64) -> AbiResult {
        (self.trap_indirect)(idx)
    }

    /// `rustsale_probe_trap_region(n)`: growing a 16-byte region slot by `n` (`n > 16` or `n < 0`)
    /// traps with 74.
    #[must_use]
    pub fn trap_region(&self, n: i64) -> AbiResult {
        (self.trap_region)(n)
    }
}

fn ro_slice(bytes: &[u8]) -> Result<RulSlice, BridgeError> {
    if !fits_abi(bytes.len()) {
        return Err(BridgeError::BufferTooLarge);
    }
    Ok(RulSlice {
        ptr: bytes.as_ptr().cast::<c_void>(),
        byte_len: bytes.len(),
    })
}

fn mut_slice(bytes: &mut [u8]) -> Result<RulSliceMut, BridgeError> {
    if !fits_abi(bytes.len()) {
        return Err(BridgeError::BufferTooLarge);
    }
    Ok(RulSliceMut {
        ptr: bytes.as_mut_ptr().cast::<c_void>(),
        byte_len: bytes.len(),
    })
}

#[cfg(test)]
mod tests {
    use super::{AbiResult, BridgeError, CoreLib, Outcome, ProbeLib, RulSlice, RulSliceMut};
    use std::path::Path;

    #[test]
    fn layouts_match_the_c_header() {
        assert_eq!(size_of::<AbiResult>(), 16);
        assert_eq!(align_of::<AbiResult>(), 8);
        assert_eq!(size_of::<RulSlice>(), 2 * size_of::<usize>());
        assert_eq!(size_of::<RulSliceMut>(), 2 * size_of::<usize>());
    }

    #[test]
    fn outcome_separates_value_trap_and_abi_error() {
        let r = |status, bits| AbiResult {
            status,
            reserved: 0,
            bits,
        };
        assert_eq!(
            r(0, (-42_i64).cast_unsigned()).outcome(),
            Outcome::Value(-42)
        );
        for code in 70..=76 {
            assert_eq!(r(code, 0).outcome(), Outcome::Trap(code));
        }
        assert_eq!(r(-4, 0).outcome(), Outcome::AbiError(-4));
        assert_eq!(r(69, 0).outcome(), Outcome::AbiError(69));
        assert_eq!(r(77, 0).outcome(), Outcome::AbiError(77));
        assert_eq!(
            r(0, 1.5_f64.to_bits()).as_f64().to_bits(),
            1.5_f64.to_bits()
        );
    }

    #[test]
    fn opening_a_missing_library_fails_closed() {
        let missing = Path::new("/nonexistent/rustsale_v4_missing.so");
        assert!(matches!(
            CoreLib::open(missing),
            Err(BridgeError::Open { .. })
        ));
        assert!(matches!(
            ProbeLib::open(missing),
            Err(BridgeError::Open { .. })
        ));
    }
}
