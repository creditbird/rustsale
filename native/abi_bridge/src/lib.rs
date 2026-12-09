//! Cross-OS loader for Rul Section 5d (`RLFX` v1) shared libraries: `dlopen`/`dlsym`/`dlclose` on
//! Unix, `LoadLibraryW`/`GetProcAddress`/`FreeLibrary` on Windows, behind a safe RAII handle.
//!
//! This is the only crate in RustSale v4 that contains `unsafe` (the NSH module crate is
//! `#![forbid(unsafe_code)]`). Every `unsafe` block carries a `// SAFETY:` comment. The C contract
//! lives in `rul-core/abi/rustsale_core.h`.
//!
//! What it guarantees: a Rul trap (`status` 70..=76) or an ABI argument error (`status < 0`) comes
//! back as data in [`AbiResult`]; it never unwinds or terminates the host process. What it does not
//! check: that `sym` really has the C signature of the `call_*` method used. The typed wrapper in
//! `native/src/rul_core.rs` is the single place that pairs symbol names with signatures.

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
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Open { path, reason } => write!(f, "cannot open {}: {reason}", path.display()),
            Self::Symbol { name, reason } => write!(f, "cannot resolve `{name}`: {reason}"),
            Self::InvalidName(name) => write!(f, "name contains an interior NUL: {name:?}"),
            Self::BufferTooLarge => f.write_str("buffer is too large for the C ABI"),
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

/// A loaded Rul shared library. Closing happens on drop, exactly once.
///
/// `Send` but not `Sync`: callers serialize calls (the C contract forbids concurrent calls on one
/// handle), typically with a `Mutex`.
pub struct RulLib {
    handle: *mut c_void,
    path: PathBuf,
}

// SAFETY: the handle is an opaque loader token with no thread affinity; `dlclose`/`FreeLibrary`
// may run on any thread. The type is deliberately not `Sync`.
unsafe impl Send for RulLib {}

impl fmt::Debug for RulLib {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RulLib").field("path", &self.path).finish()
    }
}

/// Descriptor for a caller buffer longer than `isize::MAX` cannot exist in Rust, but the check
/// keeps the conversion total instead of assuming it.
const fn fits_abi(len: usize) -> bool {
    len <= isize::MAX.unsigned_abs()
}

impl RulLib {
    /// Opens a compiled `.so` / `.dylib` / `.dll`.
    ///
    /// # Errors
    /// [`BridgeError::Open`] when the loader refuses the file.
    pub fn open(path: &Path) -> Result<Self, BridgeError> {
        let handle = os::open(path).map_err(|reason| BridgeError::Open {
            path: path.to_path_buf(),
            reason,
        })?;
        Ok(Self {
            handle,
            path: path.to_path_buf(),
        })
    }

    /// The path this library was opened from.
    #[must_use]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Whether `sym` is exported (no call is made).
    #[must_use]
    pub fn has_symbol(&self, sym: &str) -> bool {
        self.resolve(sym).is_ok()
    }

    fn resolve(&self, sym: &str) -> Result<*mut c_void, BridgeError> {
        let name = CString::new(sym).map_err(|_| BridgeError::InvalidName(sym.to_owned()))?;
        os::symbol(self.handle, &name).map_err(|reason| BridgeError::Symbol {
            name: sym.to_owned(),
            reason,
        })
    }

    /// `rul_abi_result_t sym(void)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported.
    pub fn call0(&self, sym: &str) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        // SAFETY: the caller names an export declared `rul_abi_result_t sym(void)` in
        // rustsale_core.h; the pointer is a code address in a library kept open by `&self`.
        let func: extern "C" fn() -> AbiResult =
            unsafe { std::mem::transmute::<*mut c_void, extern "C" fn() -> AbiResult>(raw) };
        Ok(func())
    }

    /// `rul_abi_result_t sym(int64_t)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported.
    pub fn call_i64(&self, sym: &str, a: i64) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        // SAFETY: the export is declared `rul_abi_result_t sym(int64_t)`; library kept open by `&self`.
        let func: extern "C" fn(i64) -> AbiResult =
            unsafe { std::mem::transmute::<*mut c_void, extern "C" fn(i64) -> AbiResult>(raw) };
        Ok(func(a))
    }

    /// `rul_abi_result_t sym(int64_t, int64_t)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported.
    pub fn call_i64_i64(&self, sym: &str, a: i64, b: i64) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        // SAFETY: the export is declared `rul_abi_result_t sym(int64_t, int64_t)`.
        let func: extern "C" fn(i64, i64) -> AbiResult = unsafe {
            std::mem::transmute::<*mut c_void, extern "C" fn(i64, i64) -> AbiResult>(raw)
        };
        Ok(func(a, b))
    }

    /// `rul_abi_result_t sym(double)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported.
    pub fn call_f64(&self, sym: &str, x: f64) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        // SAFETY: the export is declared `rul_abi_result_t sym(double)`.
        let func: extern "C" fn(f64) -> AbiResult =
            unsafe { std::mem::transmute::<*mut c_void, extern "C" fn(f64) -> AbiResult>(raw) };
        Ok(func(x))
    }

    /// `rul_abi_result_t sym(const rul_slice_t *in, int64_t)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported; [`BridgeError::BufferTooLarge`].
    pub fn call_buf_i64(
        &self,
        sym: &str,
        input: &[u8],
        arg: i64,
    ) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        let s_in = ro_slice(input)?;
        // SAFETY: the export is declared `rul_abi_result_t sym(const rul_slice_t *, int64_t)`;
        // `s_in` points at `input`, which is borrowed for the whole call; Rul keeps no pointer.
        let func: extern "C" fn(*const RulSlice, i64) -> AbiResult = unsafe {
            std::mem::transmute::<*mut c_void, extern "C" fn(*const RulSlice, i64) -> AbiResult>(
                raw,
            )
        };
        Ok(func(&raw const s_in, arg))
    }

    /// `rul_abi_result_t sym(const rul_slice_t *in, rul_slice_mut_t *out)`.
    ///
    /// # Errors
    /// [`BridgeError::Symbol`] when `sym` is not exported; [`BridgeError::BufferTooLarge`].
    pub fn call_buf_buf(
        &self,
        sym: &str,
        input: &[u8],
        output: &mut [u8],
    ) -> Result<AbiResult, BridgeError> {
        let raw = self.resolve(sym)?;
        let s_in = ro_slice(input)?;
        let mut s_out = mut_slice(output)?;
        // SAFETY: the export is declared `rul_abi_result_t sym(const rul_slice_t *, rul_slice_mut_t *)`;
        // `s_in`/`s_out` describe two disjoint Rust slices (`&[u8]`, `&mut [u8]`) borrowed for the
        // whole call, so the descriptors stay valid and the writes stay inside `output`.
        let func: extern "C" fn(*const RulSlice, *mut RulSliceMut) -> AbiResult = unsafe {
            std::mem::transmute::<
                *mut c_void,
                extern "C" fn(*const RulSlice, *mut RulSliceMut) -> AbiResult,
            >(raw)
        };
        Ok(func(&raw const s_in, &raw mut s_out))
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

impl Drop for RulLib {
    fn drop(&mut self) {
        os::close(self.handle);
        self.handle = std::ptr::null_mut();
    }
}

#[cfg(test)]
mod tests {
    use super::{AbiResult, BridgeError, Outcome, RulLib, RulSlice, RulSliceMut};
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
        let err = RulLib::open(Path::new("/nonexistent/rustsale_v4_missing.so"));
        assert!(matches!(err, Err(BridgeError::Open { .. })));
    }
}
