//! Hot-loaded Rul AI rule plugin images (#134): staging and typed calls.
//!
//! An image is the `ET_DYN` bytes the Rul AOT backend produced for `ai_rules.rls` rendered with one
//! tenant's tables. It is never written under a predictable path:
//!
//! * **memfd (default, Linux):** the bytes go into an anonymous `memfd_create` file, which is then
//!   sealed (`F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL`) and opened with `dlopen`
//!   through `/proc/self/fd/N`. The descriptor stays open in the [`AiRulePlugin`] until it is
//!   dropped, *after* `dlclose`: glibc identifies loaded objects by path, so a closed descriptor
//!   would let the next image reuse the number and get the previous image back from `dlopen`.
//! * **private directory (fallback):** if the kernel refuses an executable memfd, a fresh `mkdtemp`
//!   directory (0700) under a host-chosen base receives the image under a random name, created with
//!   `O_CREAT | O_EXCL | O_NOFOLLOW` (0600); both are removed right after `dlopen`.
//!
//! Before staging, [`check_image`] refuses bytes that would run code at load time or pull in other
//! libraries (no `PT_INTERP`, `DT_NEEDED`, `DT_INIT*` / `DT_FINI*` / `DT_PREINIT_ARRAY`), so
//! `dlopen` maps the image without executing any of it.

use std::ffi::c_void;
use std::fmt;
use std::path::Path;

use crate::{AbiResult, BridgeError, Library};

/// Export of the intent classifier (`rustsale_core.h`, AI RULE PLUGIN section).
pub const SYM_AI_CLASSIFY: &str = "rul_ai_classify_intent";
/// Export of the reply policy gate (`rustsale_core.h`, AI RULE PLUGIN section).
pub const SYM_AI_POLICY: &str = "rul_ai_policy_decide";

/// How an image was staged for `dlopen`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageBacking {
    /// Anonymous sealed `memfd` (default on Linux).
    Memfd,
    /// Private `mkdtemp` directory, removed right after `dlopen` (fallback).
    PrivateDir,
}

/// Read-only slice descriptor as the plugin exports take it (`rul_slice_t`). An empty buffer is
/// passed as `{NULL, 0}`, the only NULL the ABI accepts.
fn plugin_slice<T>(data: &[T]) -> Result<crate::RulSlice, BridgeError> {
    let byte_len = size_of_val(data);
    if !crate::fits_abi(byte_len) {
        return Err(BridgeError::BufferTooLarge);
    }
    Ok(crate::RulSlice {
        ptr: if data.is_empty() {
            std::ptr::null()
        } else {
            data.as_ptr().cast::<c_void>()
        },
        byte_len,
    })
}

type FnClassify = extern "C" fn(*const crate::RulSlice) -> AbiResult;
type FnPolicy = extern "C" fn(
    *const crate::RulSlice,
    *const crate::RulSlice,
    *const crate::RulSlice,
    f64,
    f64,
) -> AbiResult;

/// A staged and loaded image. Field order is drop order: `dlclose` first, then the memfd closes.
struct StagedImage {
    lib: Library,
    #[cfg(target_os = "linux")]
    _image_fd: Option<std::os::fd::OwnedFd>,
    backing: ImageBacking,
}

impl StagedImage {
    fn load(elf: &[u8], fallback_base: &Path) -> Result<Self, BridgeError> {
        check_image(elf)?;
        #[cfg(target_os = "linux")]
        {
            match stage::load_memfd(elf) {
                Ok((lib, fd)) => Ok(Self {
                    lib,
                    _image_fd: Some(fd),
                    backing: ImageBacking::Memfd,
                }),
                Err(memfd_err) => match stage::load_private_dir(elf, fallback_base) {
                    Ok(lib) => Ok(Self {
                        lib,
                        _image_fd: None,
                        backing: ImageBacking::PrivateDir,
                    }),
                    Err(dir_err) => Err(BridgeError::Image(format!(
                        "memfd: {memfd_err}; private dir fallback: {dir_err}"
                    ))),
                },
            }
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = fallback_base;
            Err(BridgeError::UnsupportedHost)
        }
    }

    fn load_from_private_dir(elf: &[u8], base: &Path) -> Result<Self, BridgeError> {
        check_image(elf)?;
        #[cfg(target_os = "linux")]
        {
            Ok(Self {
                lib: stage::load_private_dir(elf, base)?,
                _image_fd: None,
                backing: ImageBacking::PrivateDir,
            })
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = base;
            Err(BridgeError::UnsupportedHost)
        }
    }
}

/// A loaded AI rule plugin. Its only calls are the two AI rule exports, each through the C
/// signature `rustsale_core.h` declares; the image is unloaded (and its memfd closed) on drop.
///
/// `Send` but not `Sync`, like [`crate::CoreLib`]: one caller at a time per image.
pub struct AiRulePlugin {
    classify: FnClassify,
    policy: FnPolicy,
    // Declared last: dropped last, so the code the pointers above refer to outlives them.
    image: StagedImage,
}

impl fmt::Debug for AiRulePlugin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AiRulePlugin")
            .field("backing", &self.image.backing)
            .finish_non_exhaustive()
    }
}

impl AiRulePlugin {
    /// Stages `elf` in a sealed memfd (or, if the kernel refuses one, in a private directory under
    /// `fallback_base`), loads it and resolves the two AI rule exports.
    ///
    /// Trust model, as for [`crate::CoreLib::open`]: the bytes must be the output of a Rul AOT
    /// compile of a `cap NONE` program that declares `rul_ai_classify_intent(buf_ro) -> i64` and
    /// `rul_ai_policy_decide(buf_ro, buf_ro, buf_ro, f64, f64) -> i64` (the harness checks both
    /// before codegen, in `compile_ai_rule_plugin`), never bytes from request data. This function
    /// additionally refuses an image that would run code or load other libraries at `dlopen`.
    ///
    /// # Errors
    /// [`BridgeError::Image`] for a refused image or a staging failure, [`BridgeError::Open`] when
    /// the loader refuses it, [`BridgeError::Symbol`] when an AI rule export is missing,
    /// [`BridgeError::UnsupportedHost`] outside Linux.
    pub fn load_image(elf: &[u8], fallback_base: &Path) -> Result<Self, BridgeError> {
        Self::resolve(StagedImage::load(elf, fallback_base)?)
    }

    /// Like [`AiRulePlugin::load_image`], through the private-directory fallback only (hosts
    /// without an executable memfd, tests).
    ///
    /// # Errors
    /// See [`AiRulePlugin::load_image`].
    pub fn load_image_from_private_dir(elf: &[u8], base: &Path) -> Result<Self, BridgeError> {
        Self::resolve(StagedImage::load_from_private_dir(elf, base)?)
    }

    fn resolve(image: StagedImage) -> Result<Self, BridgeError> {
        Ok(Self {
            classify: crate::export!(image.lib, FnClassify, SYM_AI_CLASSIFY),
            policy: crate::export!(image.lib, FnPolicy, SYM_AI_POLICY),
            image,
        })
    }

    /// How the image was staged.
    #[must_use]
    pub fn backing(&self) -> ImageBacking {
        self.image.backing
    }

    /// `rul_ai_classify_intent(text)`.
    ///
    /// # Errors
    /// [`BridgeError::BufferTooLarge`] for a buffer the ABI cannot describe. A trap or an ABI
    /// argument error is data in the returned [`AbiResult`].
    pub fn classify_intent(&self, text: &[u8]) -> Result<AbiResult, BridgeError> {
        let s = plugin_slice(text)?;
        // No unsafe here: `s` describes `text`, borrowed for the whole call; the export prologue
        // validates its length against the plugin's `region_decl`.
        Ok((self.classify)(&raw const s))
    }

    /// `rul_ai_policy_decide(lower, unaccented, ctx, confidence, min_confidence)`. `ctx` must be
    /// the 8-field record of the header; any other length comes back as status `-3`.
    ///
    /// # Errors
    /// See [`AiRulePlugin::classify_intent`].
    pub fn policy_decide(
        &self,
        lower: &[u8],
        unaccented: &[u8],
        ctx: &[i64],
        confidence: f64,
        min_confidence: f64,
    ) -> Result<AbiResult, BridgeError> {
        let (a, b, c) = (
            plugin_slice(lower)?,
            plugin_slice(unaccented)?,
            plugin_slice(ctx)?,
        );
        Ok((self.policy)(
            &raw const a,
            &raw const b,
            &raw const c,
            confidence,
            min_confidence,
        ))
    }
}

/// Test fixtures of the harness that force each trap 70..76 from a hot-compiled image
/// (`rul-core/harness/fixtures/faulty_ai_rule.rls`, `faulty_diverge_recursion.rls`). Compiled only
/// with the `fault-fixtures` feature, which only the harness tests enable; the shipped app never
/// has it. Like every other handle, each export is pinned to its fixture signature here.
#[cfg(feature = "fault-fixtures")]
pub mod fault_fixtures {
    use std::fmt;
    use std::path::Path;

    use super::{ImageBacking, StagedImage};
    use crate::{AbiResult, BridgeError};

    type FnF64 = extern "C" fn(f64) -> AbiResult;
    type FnI64 = extern "C" fn(i64) -> AbiResult;
    type FnI64I64 = extern "C" fn(i64, i64) -> AbiResult;
    type FnBufI64 = extern "C" fn(*const crate::RulSlice, i64) -> AbiResult;
    type FnBufMut = extern "C" fn(*mut crate::RulSliceMut) -> AbiResult;

    const SYM_CONTRACT70: &str = "rul_fault_contract70";
    const SYM_LOOP_BOUND70: &str = "rul_fault_loop_bound70";
    const SYM_OOB71: &str = "rul_fault_oob71";
    const SYM_DIV72: &str = "rul_fault_div72";
    const SYM_CAST73: &str = "rul_fault_cast73";
    const SYM_GROW74: &str = "rul_fault_grow74";
    const SYM_RECURSE75: &str = "rul_fault_recurse75";
    const SYM_INDIRECT76: &str = "rul_fault_indirect76";

    /// `faulty_ai_rule.rls`: every trap reachable under `cap NONE`.
    pub struct FaultyPlugin {
        contract70: FnF64,
        loop_bound70: FnI64,
        oob71: FnBufI64,
        div72: FnI64I64,
        cast73: FnF64,
        grow74: FnBufMut,
        indirect76: FnI64,
        image: StagedImage,
    }

    impl fmt::Debug for FaultyPlugin {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("FaultyPlugin")
                .field("backing", &self.image.backing)
                .finish_non_exhaustive()
        }
    }

    impl FaultyPlugin {
        /// Loads the compiled `faulty_ai_rule.rls` image (memfd, private-dir fallback).
        ///
        /// # Errors
        /// As [`super::AiRulePlugin::load_image`].
        pub fn load_image(elf: &[u8], fallback_base: &Path) -> Result<Self, BridgeError> {
            let image = StagedImage::load(elf, fallback_base)?;
            Ok(Self {
                contract70: crate::export!(image.lib, FnF64, SYM_CONTRACT70),
                loop_bound70: crate::export!(image.lib, FnI64, SYM_LOOP_BOUND70),
                oob71: crate::export!(image.lib, FnBufI64, SYM_OOB71),
                div72: crate::export!(image.lib, FnI64I64, SYM_DIV72),
                cast73: crate::export!(image.lib, FnF64, SYM_CAST73),
                grow74: crate::export!(image.lib, FnBufMut, SYM_GROW74),
                indirect76: crate::export!(image.lib, FnI64, SYM_INDIRECT76),
                image,
            })
        }

        /// How the image was staged.
        #[must_use]
        pub fn backing(&self) -> ImageBacking {
            self.image.backing
        }

        /// `rul_fault_contract70(x)`: NaN/Inf traps 70, else returns `x`.
        #[must_use]
        pub fn contract70(&self, x: f64) -> AbiResult {
            (self.contract70)(x)
        }

        /// `rul_fault_loop_bound70(n)`: `n` above the proven loop bound traps 70.
        #[must_use]
        pub fn loop_bound70(&self, n: i64) -> AbiResult {
            (self.loop_bound70)(n)
        }

        /// `rul_fault_oob71(buf, idx)`: `buf[idx]`; out of range traps 71.
        ///
        /// # Errors
        /// [`BridgeError::BufferTooLarge`].
        pub fn oob71(&self, buf: &[u8], idx: i64) -> Result<AbiResult, BridgeError> {
            let s = super::plugin_slice(buf)?;
            Ok((self.oob71)(&raw const s, idx))
        }

        /// `rul_fault_div72(a, b)`: `b == 0` or `i64::MIN / -1` traps 72.
        #[must_use]
        pub fn div72(&self, a: i64, b: i64) -> AbiResult {
            (self.div72)(a, b)
        }

        /// `rul_fault_cast73(x)`: NaN / out of range traps 73.
        #[must_use]
        pub fn cast73(&self, x: f64) -> AbiResult {
            (self.cast73)(x)
        }

        /// `rul_fault_grow74(buf)`: tries to grow a caller-pinned `i64` buffer, traps 74.
        ///
        /// # Errors
        /// [`BridgeError::BufferTooLarge`].
        pub fn grow74(&self, buf: &mut [i64]) -> Result<AbiResult, BridgeError> {
            let byte_len = size_of_val(buf);
            if !crate::fits_abi(byte_len) {
                return Err(BridgeError::BufferTooLarge);
            }
            let mut s = crate::RulSliceMut {
                ptr: if buf.is_empty() {
                    std::ptr::null_mut()
                } else {
                    buf.as_mut_ptr().cast()
                },
                byte_len,
            };
            Ok((self.grow74)(&raw mut s))
        }

        /// `rul_fault_indirect76(i)`: `i != 0` traps 76.
        #[must_use]
        pub fn indirect76(&self, i: i64) -> AbiResult {
            (self.indirect76)(i)
        }
    }

    /// `faulty_diverge_recursion.rls` (`cap DIVERGE`): unbounded recursion traps 75.
    pub struct DivergePlugin {
        recurse75: FnI64,
        image: StagedImage,
    }

    impl fmt::Debug for DivergePlugin {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            f.debug_struct("DivergePlugin")
                .field("backing", &self.image.backing)
                .finish_non_exhaustive()
        }
    }

    impl DivergePlugin {
        /// Loads the compiled `faulty_diverge_recursion.rls` image.
        ///
        /// # Errors
        /// As [`super::AiRulePlugin::load_image`].
        pub fn load_image(elf: &[u8], fallback_base: &Path) -> Result<Self, BridgeError> {
            let image = StagedImage::load(elf, fallback_base)?;
            Ok(Self {
                recurse75: crate::export!(image.lib, FnI64, SYM_RECURSE75),
                image,
            })
        }

        /// `rul_fault_recurse75(n)`: recursion `n` deep; past the call depth limit traps 75.
        #[must_use]
        pub fn recurse75(&self, n: i64) -> AbiResult {
            (self.recurse75)(n)
        }
    }
}

// ---- image check ------------------------------------------------------------------------------

const PT_DYNAMIC: u32 = 2;
const PT_INTERP: u32 = 3;
const DT_NULL: i64 = 0;
/// Dynamic tags that make `dlopen` load another library or run image code.
const FORBIDDEN_DT: [(i64, &str); 6] = [
    (1, "DT_NEEDED"),
    (12, "DT_INIT"),
    (13, "DT_FINI"),
    (25, "DT_INIT_ARRAY"),
    (26, "DT_FINI_ARRAY"),
    (32, "DT_PREINIT_ARRAY"),
];

#[cfg(target_arch = "x86_64")]
const HOST_MACHINE: Option<u16> = Some(62);
#[cfg(target_arch = "aarch64")]
const HOST_MACHINE: Option<u16> = Some(183);
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const HOST_MACHINE: Option<u16> = None;

fn read<const N: usize>(elf: &[u8], at: usize) -> Result<[u8; N], BridgeError> {
    at.checked_add(N)
        .and_then(|end| elf.get(at..end))
        .and_then(|b| <[u8; N]>::try_from(b).ok())
        .ok_or_else(|| BridgeError::Image(format!("truncated ELF at offset {at}")))
}

fn u16_at(elf: &[u8], at: usize) -> Result<u16, BridgeError> {
    Ok(u16::from_le_bytes(read(elf, at)?))
}

fn u32_at(elf: &[u8], at: usize) -> Result<u32, BridgeError> {
    Ok(u32::from_le_bytes(read(elf, at)?))
}

fn u64_at(elf: &[u8], at: usize) -> Result<u64, BridgeError> {
    Ok(u64::from_le_bytes(read(elf, at)?))
}

fn usize_of(v: u64) -> Result<usize, BridgeError> {
    usize::try_from(v).map_err(|_| BridgeError::Image("ELF offset out of range".to_owned()))
}

/// Refuses anything but a little-endian ELF64 shared object for this host's machine whose loading
/// runs no image code and pulls in no other library.
///
/// # Errors
/// [`BridgeError::Image`] naming the first reason.
pub fn check_image(elf: &[u8]) -> Result<(), BridgeError> {
    let bad = |why: &str| Err(BridgeError::Image(why.to_owned()));
    if read::<4>(elf, 0)? != *b"\x7fELF" {
        return bad("not an ELF image");
    }
    // EI_CLASS = ELFCLASS64, EI_DATA = ELFDATA2LSB
    if read::<2>(elf, 4)? != [2, 1] {
        return bad("not a little-endian ELF64 image");
    }
    // e_type = ET_DYN
    if u16_at(elf, 16)? != 3 {
        return bad("not a shared object (ET_DYN)");
    }
    if HOST_MACHINE.is_some_and(|m| u16_at(elf, 18).ok() != Some(m)) {
        return bad("built for another machine");
    }
    let phoff = usize_of(u64_at(elf, 32)?)?;
    let phentsize = usize::from(u16_at(elf, 54)?);
    let phnum = usize::from(u16_at(elf, 56)?);
    if phentsize < 56 {
        return bad("bad program header size");
    }
    let mut dynamic = None;
    for i in 0..phnum {
        let ph = i
            .checked_mul(phentsize)
            .and_then(|o| o.checked_add(phoff))
            .ok_or_else(|| BridgeError::Image("program header offset overflow".to_owned()))?;
        match u32_at(elf, ph)? {
            PT_INTERP => return bad("has an interpreter (PT_INTERP)"),
            PT_DYNAMIC => {
                dynamic = Some((
                    usize_of(u64_at(elf, ph + 8)?)?,
                    usize_of(u64_at(elf, ph + 32)?)?,
                ));
            }
            _ => {}
        }
    }
    let Some((off, size)) = dynamic else {
        return bad("no dynamic section");
    };
    let mut at = off;
    let end = off
        .checked_add(size)
        .ok_or_else(|| BridgeError::Image("dynamic section overflow".to_owned()))?;
    if elf.get(off..end).is_none() {
        return bad("dynamic section lies outside the image");
    }
    while at < end {
        let tag = i64::from_le_bytes(read(elf, at)?);
        if tag == DT_NULL {
            return Ok(());
        }
        if let Some((_, name)) = FORBIDDEN_DT.iter().find(|(t, _)| *t == tag) {
            return Err(BridgeError::Image(format!(
                "{name}: loading it would run image code or load another library"
            )));
        }
        at = at
            .checked_add(16)
            .ok_or_else(|| BridgeError::Image("dynamic section overflow".to_owned()))?;
    }
    bad("dynamic section is not terminated")
}

// ---- staging (Linux) --------------------------------------------------------------------------

/// Image staging: sealed memfd, or a private `mkdtemp` directory. Public items exist for the
/// staging tests (`tests/plugin_staging.rs`); they never load anything.
#[cfg(target_os = "linux")]
pub mod stage {
    use std::ffi::{CStr, OsString, c_char, c_int, c_uint, c_void};
    use std::fs::{File, OpenOptions};
    use std::io::Write;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::{Path, PathBuf};

    use crate::{BridgeError, Library};

    const MFD_CLOEXEC: c_uint = 0x0001;
    const MFD_ALLOW_SEALING: c_uint = 0x0002;
    const MFD_EXEC: c_uint = 0x0010;
    const F_ADD_SEALS: c_int = 1033;
    const F_SEAL_SEAL: c_int = 0x0001;
    const F_SEAL_SHRINK: c_int = 0x0002;
    const F_SEAL_GROW: c_int = 0x0004;
    const F_SEAL_WRITE: c_int = 0x0008;
    const EINVAL: i32 = 22;
    #[cfg(any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc64"
    ))]
    const O_NOFOLLOW: c_int = 0o100_000;
    #[cfg(not(any(
        target_arch = "aarch64",
        target_arch = "arm",
        target_arch = "powerpc64"
    )))]
    const O_NOFOLLOW: c_int = 0o400_000;

    /// Name of every memfd image (`/memfd:rul-plugin` in `/proc/self/maps`).
    pub const MEMFD_NAME: &CStr = c"rul-plugin";

    unsafe extern "C" {
        fn memfd_create(name: *const c_char, flags: c_uint) -> c_int;
        fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
        fn mkdtemp(template: *mut c_char) -> *mut c_char;
        fn getrandom(buf: *mut c_void, len: usize, flags: c_uint) -> isize;
    }

    fn io(e: std::io::Error) -> BridgeError {
        BridgeError::Image(e.to_string())
    }

    fn memfd() -> std::io::Result<OwnedFd> {
        let flags = MFD_CLOEXEC | MFD_ALLOW_SEALING;
        // SAFETY: `MEMFD_NAME` is NUL-terminated and static; the call takes no other pointers and
        // returns a new descriptor or -1.
        let mut fd = unsafe { memfd_create(MEMFD_NAME.as_ptr(), flags | MFD_EXEC) };
        if fd < 0 && std::io::Error::last_os_error().raw_os_error() == Some(EINVAL) {
            // Kernels before 6.3 do not know MFD_EXEC; their memfds are executable anyway.
            // SAFETY: as above.
            fd = unsafe { memfd_create(MEMFD_NAME.as_ptr(), flags) };
        }
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `fd` is a fresh descriptor that nothing else owns.
        Ok(unsafe { OwnedFd::from_raw_fd(fd) })
    }

    /// Writes the image into a memfd, seals it (no write / grow / shrink / further seals) and
    /// `dlopen`s it through `/proc/self/fd/N`. Returns the descriptor, which must stay open while
    /// the library is loaded (see the module docs).
    pub(crate) fn load_memfd(elf: &[u8]) -> Result<(Library, OwnedFd), BridgeError> {
        let mut file = File::from(memfd().map_err(io)?);
        file.write_all(elf).map_err(io)?;
        let seals = F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL;
        // SAFETY: plain fcntl(F_ADD_SEALS, int) on a descriptor we own; no pointers involved.
        if unsafe { fcntl(file.as_raw_fd(), F_ADD_SEALS, seals) } != 0 {
            return Err(io(std::io::Error::last_os_error()));
        }
        let lib = Library::open_staged(Path::new(&format!("/proc/self/fd/{}", file.as_raw_fd())))?;
        Ok((lib, OwnedFd::from(file)))
    }

    /// A `mkdtemp` directory (mode 0700, unpredictable name), removed on drop when empty.
    #[derive(Debug)]
    pub struct PrivateDir(PathBuf);

    impl PrivateDir {
        /// The directory.
        #[must_use]
        pub fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for PrivateDir {
        fn drop(&mut self) {
            // Best effort: the directory only ever holds the image, which is removed first.
            let _ = std::fs::remove_dir(&self.0);
        }
    }

    /// Creates `base/rul-plugin-XXXXXX` with `mkdtemp` (mode 0700).
    ///
    /// # Errors
    /// The `mkdtemp` error (e.g. `base` missing or not writable).
    pub fn make_private_dir(base: &Path) -> std::io::Result<PrivateDir> {
        let mut template = base.join("rul-plugin-XXXXXX").into_os_string().into_vec();
        if template.contains(&0) {
            return Err(std::io::Error::from(std::io::ErrorKind::InvalidInput));
        }
        template.push(0);
        // SAFETY: `template` is a writable, NUL-terminated buffer ending in "XXXXXX" that outlives
        // the call; mkdtemp only rewrites those six bytes in place.
        let made = unsafe { mkdtemp(template.as_mut_ptr().cast()) };
        if made.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        template.pop();
        Ok(PrivateDir(PathBuf::from(OsString::from_vec(template))))
    }

    /// 24 hex chars from the kernel CSPRNG (falls back to the std per-process random hasher keys;
    /// the directory name is already unpredictable and private).
    #[must_use]
    pub fn random_name() -> String {
        let mut bytes = [0_u8; 12];
        // SAFETY: `bytes` is a valid writable buffer of `bytes.len()` bytes.
        let n = unsafe { getrandom(bytes.as_mut_ptr().cast(), bytes.len(), 0) };
        if usize::try_from(n).ok() != Some(bytes.len()) {
            use std::hash::{BuildHasher, Hasher};
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_usize(bytes.as_ptr() as usize);
            for (dst, src) in bytes.iter_mut().zip(h.finish().to_le_bytes()) {
                *dst = src;
            }
        }
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// Creates `dir/name` with `O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`, mode 0600. Fails with
    /// `AlreadyExists` (or `ELOOP`) instead of following or truncating anything already there,
    /// symlinks included.
    ///
    /// # Errors
    /// The `open` error.
    pub fn create_image_file(dir: &Path, name: &str) -> std::io::Result<(PathBuf, File)> {
        let path = dir.join(name);
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(O_NOFOLLOW)
            .open(&path)?;
        Ok((path, file))
    }

    /// Whether a `/proc/self/maps` line maps a memfd image staged here.
    #[must_use]
    pub fn is_memfd_mapping(line: &str) -> bool {
        line.contains(&format!(
            "/memfd:{}",
            String::from_utf8_lossy(MEMFD_NAME.to_bytes())
        ))
    }

    pub(crate) fn load_private_dir(elf: &[u8], base: &Path) -> Result<Library, BridgeError> {
        let dir = make_private_dir(base).map_err(io)?;
        let name = format!("{}.so", random_name());
        let (path, mut file) = create_image_file(dir.path(), &name).map_err(io)?;
        let written = file.write_all(elf);
        drop(file);
        let lib = match written {
            Ok(()) => Library::open(&path),
            Err(e) => Err(io(e)),
        };
        let removed = std::fs::remove_file(&path);
        drop(dir);
        let lib = lib?;
        removed.map_err(io)?;
        Ok(lib)
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    #![allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )]

    use std::os::unix::fs::{PermissionsExt, symlink};

    use super::stage::{PrivateDir, create_image_file, make_private_dir, random_name};
    use super::{AiRulePlugin, check_image};
    use crate::BridgeError;

    const ELOOP: i32 = 40;

    fn scratch() -> PrivateDir {
        make_private_dir(&std::env::temp_dir()).unwrap()
    }

    /// A minimal ELF64 LE `ET_DYN` header for this host with one `PT_DYNAMIC` whose entries are
    /// `tags` followed by `DT_NULL`.
    fn elf_with_dynamic(tags: &[i64], extra_phdr_type: Option<u32>) -> Vec<u8> {
        let phnum: u16 = if extra_phdr_type.is_some() { 2 } else { 1 };
        let phoff = 64_usize;
        let dyn_off = phoff + 56 * usize::from(phnum);
        let dyn_size = 16 * (tags.len() + 1);
        let mut e = vec![0_u8; dyn_off + dyn_size];
        e[..4].copy_from_slice(b"\x7fELF");
        e[4] = 2;
        e[5] = 1;
        e[6] = 1;
        e[16..18].copy_from_slice(&3_u16.to_le_bytes());
        let machine: u16 = if cfg!(target_arch = "aarch64") {
            183
        } else {
            62
        };
        e[18..20].copy_from_slice(&machine.to_le_bytes());
        e[32..40].copy_from_slice(&(phoff as u64).to_le_bytes());
        e[54..56].copy_from_slice(&56_u16.to_le_bytes());
        e[56..58].copy_from_slice(&phnum.to_le_bytes());
        let ph = phoff;
        e[ph..ph + 4].copy_from_slice(&2_u32.to_le_bytes());
        e[ph + 8..ph + 16].copy_from_slice(&(dyn_off as u64).to_le_bytes());
        e[ph + 32..ph + 40].copy_from_slice(&(dyn_size as u64).to_le_bytes());
        if let Some(t) = extra_phdr_type {
            e[ph + 56..ph + 60].copy_from_slice(&t.to_le_bytes());
        }
        for (i, tag) in tags.iter().enumerate() {
            let at = dyn_off + 16 * i;
            e[at..at + 8].copy_from_slice(&tag.to_le_bytes());
        }
        e
    }

    fn refused(elf: &[u8]) -> String {
        match check_image(elf) {
            Err(BridgeError::Image(why)) => why,
            other => panic!("image must be refused, got {other:?}"),
        }
    }

    #[test]
    fn image_check_accepts_a_plain_shared_object() {
        // DT_HASH, DT_STRTAB, DT_SYMTAB: what the Rul AOT backend emits.
        check_image(&elf_with_dynamic(&[4, 5, 6], None)).unwrap();
    }

    #[test]
    fn image_check_refuses_load_time_code_and_dependencies() {
        for (tag, name) in [
            (1, "DT_NEEDED"),
            (12, "DT_INIT"),
            (13, "DT_FINI"),
            (25, "DT_INIT_ARRAY"),
            (26, "DT_FINI_ARRAY"),
            (32, "DT_PREINIT_ARRAY"),
        ] {
            assert!(
                refused(&elf_with_dynamic(&[4, tag], None)).contains(name),
                "{name}"
            );
        }
        assert!(refused(&elf_with_dynamic(&[4], Some(3))).contains("PT_INTERP"));
    }

    #[test]
    fn image_check_refuses_malformed_bytes_without_panicking() {
        assert!(refused(b"").contains("truncated"));
        assert!(refused(b"MZ\0\0").contains("not an ELF"));
        let good = elf_with_dynamic(&[4], None);
        for cut in [5, 20, 60, 70, good.len() - 1] {
            let _ = refused(&good[..cut]);
        }
        let mut exec = good.clone();
        exec[16] = 2; // ET_EXEC
        assert!(refused(&exec).contains("ET_DYN"));
        let mut other = good.clone();
        other[18..20].copy_from_slice(&8_u16.to_le_bytes()); // MIPS
        assert!(refused(&other).contains("machine"));
        let mut unterminated = good.clone();
        let len = unterminated.len();
        unterminated[len - 16..len - 8].copy_from_slice(&4_i64.to_le_bytes());
        assert!(refused(&unterminated).contains("not terminated"));
        let mut huge = good;
        huge[56..58].copy_from_slice(&u16::MAX.to_le_bytes());
        let _ = refused(&huge);
    }

    #[test]
    fn a_refused_image_is_never_staged() {
        let base = scratch();
        let err = AiRulePlugin::load_image_from_private_dir(b"not elf", base.path()).unwrap_err();
        assert!(matches!(err, BridgeError::Image(_)));
        assert_eq!(std::fs::read_dir(base.path()).unwrap().count(), 0);
    }

    /// B2 (PR #140): the fallback directory is fresh, private (0700) and gone after drop.
    #[test]
    fn private_dir_is_fresh_0700_and_removed() {
        let base = scratch();
        let a = make_private_dir(base.path()).unwrap();
        let b = make_private_dir(base.path()).unwrap();
        assert_ne!(a.path(), b.path());
        for d in [&a, &b] {
            let meta = std::fs::symlink_metadata(d.path()).unwrap();
            assert!(meta.is_dir());
            assert_eq!(meta.permissions().mode() & 0o777, 0o700);
            assert!(d.path().starts_with(base.path()));
        }
        let (pa, pb) = (a.path().to_path_buf(), b.path().to_path_buf());
        drop((a, b));
        assert!(!pa.exists() && !pb.exists());
    }

    /// B2 (Alice's repro, at the primitive): a planted symlink, dangling symlink or file at the
    /// image path is never followed, truncated or overwritten.
    #[test]
    fn image_file_creation_never_follows_or_truncates() {
        let base = scratch();
        let dir = base.path();
        let victim = dir.join("victim.txt");
        std::fs::write(&victim, b"victim data").unwrap();
        symlink(&victim, dir.join("link.so")).unwrap();
        symlink(dir.join("not-there"), dir.join("dangling.so")).unwrap();
        std::fs::write(dir.join("taken.so"), b"old").unwrap();
        for name in ["link.so", "dangling.so", "taken.so"] {
            let err = create_image_file(dir, name).expect_err(name);
            assert!(
                err.kind() == std::io::ErrorKind::AlreadyExists
                    || err.raw_os_error() == Some(ELOOP),
                "{name}: {err:?}"
            );
        }
        assert_eq!(std::fs::read(&victim).unwrap(), b"victim data");
        assert!(!dir.join("not-there").exists());
        assert_eq!(std::fs::read(dir.join("taken.so")).unwrap(), b"old");
        let (path, _file) = create_image_file(dir, "fresh.so").unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        for entry in std::fs::read_dir(dir).unwrap() {
            std::fs::remove_file(entry.unwrap().path()).unwrap();
        }
    }

    #[test]
    fn image_names_are_random() {
        let (a, b) = (random_name(), random_name());
        assert_eq!(a.len(), 24);
        assert_ne!(a, b);
    }
}
