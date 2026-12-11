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
//! libraries: no `PT_INTERP`, only the dynamic tags the Rul AOT backend emits (an allow-list, so
//! `DT_NEEDED`, `DT_INIT*`, `DT_FILTER`, `DT_AUXILIARY`, ... are all refused) and only `NONE` /
//! `RELATIVE` relocations (no symbol binding, no `IRELATIVE` resolver), so `dlopen` maps the image
//! without executing any of it.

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
    image_fd: Option<std::os::fd::OwnedFd>,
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
                    image_fd: Some(fd),
                    backing: ImageBacking::Memfd,
                }),
                Err(memfd_err) => match stage::load_private_dir(elf, fallback_base) {
                    Ok(lib) => Ok(Self {
                        lib,
                        image_fd: None,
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
                image_fd: None,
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

    /// The seals on the memfd holding the image (`fcntl(F_GET_SEALS)`), read now: every
    /// memfd-backed image carries `stage::IMAGE_SEALS`. `None` for the private-directory fallback
    /// (and outside Linux).
    #[must_use]
    pub fn memfd_seals(&self) -> Option<std::io::Result<i32>> {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsFd;
            self.image
                .image_fd
                .as_ref()
                .map(|fd| stage::seals(fd.as_fd()))
        }
        #[cfg(not(target_os = "linux"))]
        {
            None
        }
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

const PT_LOAD: u32 = 1;
const PT_DYNAMIC: u32 = 2;
const PT_INTERP: u32 = 3;
const DT_NULL: i64 = 0;
const DT_RELA: i64 = 7;
const DT_RELASZ: i64 = 8;
const DT_RELAENT: i64 = 9;
/// Size of one `Elf64_Phdr`.
const PHDR_SIZE: usize = 56;
/// Size of one `Elf64_Rela` entry.
const RELA_ENTRY: usize = 24;

/// The only dynamic tags an image may carry (besides the terminating `DT_NULL`): exactly what the
/// Rul v1.2.0 AOT backend writes for an `ET_DYN` image on x86_64 and aarch64 (`DT_HASH`,
/// `DT_STRTAB`, `DT_SYMTAB`, `DT_RELA`, `DT_RELASZ`, `DT_RELAENT`, `DT_STRSZ`, `DT_SYMENT`). None
/// of them names another object or code to run. Any other tag is refused, known or not, so a
/// loader feature added later (or one missed here) cannot slip through.
const ALLOWED_DT: [i64; 8] = [4, 5, 6, DT_RELA, DT_RELASZ, DT_RELAENT, 10, 11];

/// Names of refused tags, for the error message only; refusal does not depend on this list.
const REFUSED_DT_NAMES: [(i64, &str); 22] = [
    (1, "DT_NEEDED"),
    (3, "DT_PLTGOT"),
    (12, "DT_INIT"),
    (13, "DT_FINI"),
    (14, "DT_SONAME"),
    (15, "DT_RPATH"),
    (16, "DT_SYMBOLIC"),
    (17, "DT_REL"),
    (20, "DT_PLTREL"),
    (21, "DT_DEBUG"),
    (22, "DT_TEXTREL"),
    (23, "DT_JMPREL"),
    (24, "DT_BIND_NOW"),
    (25, "DT_INIT_ARRAY"),
    (26, "DT_FINI_ARRAY"),
    (29, "DT_RUNPATH"),
    (30, "DT_FLAGS"),
    (32, "DT_PREINIT_ARRAY"),
    (36, "DT_RELR"),
    (0x6fff_fef5, "DT_GNU_HASH"),
    (0x7fff_fffd, "DT_AUXILIARY"),
    (0x7fff_ffff, "DT_FILTER"),
];

/// Relocation types an image may carry in its `DT_RELA` table: `NONE` and `RELATIVE` only. Both
/// are resolved without a symbol lookup and without running code. Everything else is refused:
/// symbol bindings (`GLOB_DAT`, `JUMP_SLOT`, `64`, `COPY`, TLS) would let the image reach host
/// symbols, and `IRELATIVE` runs an image function (an ifunc resolver) inside `dlopen`.
#[cfg(target_arch = "x86_64")]
const ALLOWED_RELOC: [(u32, &str); 2] = [(0, "R_X86_64_NONE"), (8, "R_X86_64_RELATIVE")];
#[cfg(target_arch = "aarch64")]
const ALLOWED_RELOC: [(u32, &str); 2] = [(0, "R_AARCH64_NONE"), (1027, "R_AARCH64_RELATIVE")];
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const ALLOWED_RELOC: [(u32, &str); 0] = [];

/// Names of refused relocation types, for the error message only.
#[cfg(target_arch = "x86_64")]
const REFUSED_RELOC_NAMES: [(u32, &str); 8] = [
    (1, "R_X86_64_64"),
    (5, "R_X86_64_COPY"),
    (6, "R_X86_64_GLOB_DAT"),
    (7, "R_X86_64_JUMP_SLOT"),
    (16, "R_X86_64_DTPMOD64"),
    (17, "R_X86_64_DTPOFF64"),
    (18, "R_X86_64_TPOFF64"),
    (37, "R_X86_64_IRELATIVE"),
];
#[cfg(target_arch = "aarch64")]
const REFUSED_RELOC_NAMES: [(u32, &str); 8] = [
    (257, "R_AARCH64_ABS64"),
    (1024, "R_AARCH64_COPY"),
    (1025, "R_AARCH64_GLOB_DAT"),
    (1026, "R_AARCH64_JUMP_SLOT"),
    (1028, "R_AARCH64_TLS_DTPMOD"),
    (1029, "R_AARCH64_TLS_DTPREL"),
    (1030, "R_AARCH64_TLS_TPREL"),
    (1032, "R_AARCH64_IRELATIVE"),
];
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const REFUSED_RELOC_NAMES: [(u32, &str); 0] = [];

#[cfg(target_arch = "x86_64")]
const HOST_MACHINE: Option<u16> = Some(62);
#[cfg(target_arch = "aarch64")]
const HOST_MACHINE: Option<u16> = Some(183);
#[cfg(not(any(target_arch = "x86_64", target_arch = "aarch64")))]
const HOST_MACHINE: Option<u16> = None;

fn image_err(why: impl Into<String>) -> BridgeError {
    BridgeError::Image(why.into())
}

fn read<const N: usize>(elf: &[u8], at: usize) -> Result<[u8; N], BridgeError> {
    at.checked_add(N)
        .and_then(|end| elf.get(at..end))
        .and_then(|b| <[u8; N]>::try_from(b).ok())
        .ok_or_else(|| image_err(format!("truncated ELF at offset {at}")))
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
    usize::try_from(v).map_err(|_| image_err("ELF offset out of range"))
}

fn offset_add(a: usize, b: usize) -> Result<usize, BridgeError> {
    a.checked_add(b)
        .ok_or_else(|| image_err("ELF offset overflow"))
}

/// Largest page the loader may map with: 4 KiB on x86_64, up to 64 KiB on aarch64 kernels. Two
/// `PT_LOAD`s whose spans, rounded out to this size, touch may share a page in memory.
#[cfg(target_arch = "x86_64")]
const MAX_PAGE: u64 = 0x1000;
#[cfg(not(target_arch = "x86_64"))]
const MAX_PAGE: u64 = 0x1_0000;

/// One `PT_LOAD`: `p_vaddr .. p_vaddr + p_filesz` is file bytes `p_offset ..`, the rest up to
/// `p_memsz` is zero-filled.
#[derive(Clone, Copy)]
struct LoadSegment {
    offset: u64,
    vaddr: u64,
    filesz: u64,
    memsz: u64,
}

impl LoadSegment {
    /// End of the segment in memory (`p_vaddr + p_memsz`).
    fn mem_end(self) -> Result<u64, BridgeError> {
        self.vaddr
            .checked_add(self.memsz)
            .ok_or_else(|| image_err("PT_LOAD segment wraps the address space"))
    }

    /// Which file bytes the segment maps at a given address: `vaddr - delta`.
    fn delta(self) -> u64 {
        self.vaddr.wrapping_sub(self.offset)
    }
}

/// The loader maps `PT_LOAD`s one after another with `MAP_FIXED`, so where two cover the same
/// address, the later one wins, while [`file_offset`] takes the first. Refuse every layout where
/// that could differ: segments must be in ascending `p_vaddr` order, must not overlap in memory,
/// and two that may share a page must map the same file bytes there (same `p_vaddr - p_offset`).
///
/// Neighbours suffice for the page rule: with ordered, disjoint segments, any pair sharing a page
/// has every segment between them in that page too, and equal deltas chain.
fn check_loads(loads: &[LoadSegment]) -> Result<(), BridgeError> {
    if loads.is_empty() {
        return Err(image_err("no loadable segment (PT_LOAD)"));
    }
    for seg in loads {
        if seg.filesz > seg.memsz {
            return Err(image_err("PT_LOAD p_filesz exceeds p_memsz"));
        }
        seg.mem_end()?;
    }
    for pair in loads.windows(2) {
        let [a, b] = pair else { continue };
        let a_end = a.mem_end()?;
        if b.vaddr <= a.vaddr || b.vaddr < a_end {
            return Err(image_err(
                "PT_LOAD segments overlap or are not in ascending p_vaddr order (the loader maps \
                 them in order, the later one wins)",
            ));
        }
        let a_last_page = a_end.saturating_add(MAX_PAGE - 1) & !(MAX_PAGE - 1);
        if b.vaddr & !(MAX_PAGE - 1) < a_last_page && a.delta() != b.delta() {
            return Err(image_err(
                "PT_LOAD segments share a page but map different file bytes into it",
            ));
        }
    }
    Ok(())
}

/// File offset of `len` bytes at virtual address `vaddr`, which must lie inside one segment's
/// file-backed range. `what` names the table for the error. Unique once [`check_loads`] passed.
fn file_offset(
    loads: &[LoadSegment],
    vaddr: u64,
    len: u64,
    what: &str,
) -> Result<usize, BridgeError> {
    for seg in loads {
        let Some(delta) = vaddr.checked_sub(seg.vaddr) else {
            continue;
        };
        if delta.checked_add(len).is_some_and(|end| end <= seg.filesz) {
            let off = seg
                .offset
                .checked_add(delta)
                .ok_or_else(|| image_err("ELF offset overflow"))?;
            return usize_of(off);
        }
    }
    Err(image_err(format!(
        "{what} lies outside the file-backed part of the loaded segments"
    )))
}

/// `PT_DYNAMIC`'s fields that matter: the loader reads the table at `p_vaddr` and ignores
/// `p_offset`.
#[derive(Clone, Copy)]
struct DynamicHeader {
    offset: u64,
    vaddr: u64,
    filesz: u64,
}

fn dt_name(tag: i64) -> String {
    REFUSED_DT_NAMES
        .iter()
        .find(|(t, _)| *t == tag)
        .map_or_else(|| format!("dynamic tag {tag:#x}"), |(_, n)| (*n).to_owned())
}

fn reloc_name(kind: u32) -> String {
    REFUSED_RELOC_NAMES
        .iter()
        .find(|(t, _)| *t == kind)
        .map_or_else(
            || format!("relocation type {kind}"),
            |(_, n)| (*n).to_owned(),
        )
}

/// Refuses anything but a little-endian ELF64 shared object for this host's machine whose loading
/// runs no image code and pulls in no other library.
///
/// Allow-lists, not deny-lists: the dynamic table may hold only `DT_HASH`, `DT_STRTAB`,
/// `DT_SYMTAB`, `DT_STRSZ`, `DT_SYMENT`, `DT_RELA`, `DT_RELASZ` and `DT_RELAENT` (each at most
/// once) before `DT_NULL`, and the `DT_RELA` table only `R_*_NONE` / `R_*_RELATIVE` entries.
///
/// Both tables are read where the loader reads them: at their virtual address, through the
/// `PT_LOAD` that maps it. `PT_DYNAMIC`'s `p_offset` must agree with its `p_vaddr`, and the
/// `PT_LOAD`s must be ordered and disjoint with no page shared between different file bytes, so
/// there is one answer to "which bytes does the loader see here" (#150 QA).
///
/// # Errors
/// [`BridgeError::Image`] naming the first reason.
pub fn check_image(elf: &[u8]) -> Result<(), BridgeError> {
    let bad = |why: &str| Err(image_err(why));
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
    // glibc refuses any other entry size, so a different stride here could only disagree with it.
    if phentsize != PHDR_SIZE {
        return bad("bad program header size");
    }
    let mut dynamic = None;
    let mut loads = Vec::new();
    for i in 0..phnum {
        let ph = i
            .checked_mul(phentsize)
            .and_then(|o| o.checked_add(phoff))
            .ok_or_else(|| image_err("program header offset overflow"))?;
        match u32_at(elf, ph)? {
            PT_INTERP => return bad("has an interpreter (PT_INTERP)"),
            PT_DYNAMIC => {
                if dynamic.is_some() {
                    return bad("more than one PT_DYNAMIC");
                }
                dynamic = Some(DynamicHeader {
                    offset: u64_at(elf, offset_add(ph, 8)?)?,
                    vaddr: u64_at(elf, offset_add(ph, 16)?)?,
                    filesz: u64_at(elf, offset_add(ph, 32)?)?,
                });
            }
            PT_LOAD => loads.push(LoadSegment {
                offset: u64_at(elf, offset_add(ph, 8)?)?,
                vaddr: u64_at(elf, offset_add(ph, 16)?)?,
                filesz: u64_at(elf, offset_add(ph, 32)?)?,
                memsz: u64_at(elf, offset_add(ph, 40)?)?,
            }),
            _ => {}
        }
    }
    let Some(dynamic) = dynamic else {
        return bad("no dynamic section");
    };
    check_loads(&loads)?;
    // The loader finds the table at p_vaddr (glibc `l_ld`), so read it there: through the PT_LOAD
    // that maps p_vaddr, exactly like the DT_RELA table. A p_offset pointing anywhere else would
    // let this check read one table while the loader acts on another.
    let off = file_offset(&loads, dynamic.vaddr, dynamic.filesz, "dynamic section")?;
    if u64::try_from(off).ok() != Some(dynamic.offset) {
        return bad(
            "PT_DYNAMIC p_offset does not match its p_vaddr (the loader reads the table at p_vaddr)",
        );
    }
    let size = usize_of(dynamic.filesz)?;
    let end = offset_add(off, size)?;
    if elf.get(off..end).is_none() {
        return bad("dynamic section lies outside the image");
    }
    let mut seen: [Option<u64>; ALLOWED_DT.len()] = [None; ALLOWED_DT.len()];
    let mut at = off;
    let mut terminated = false;
    while at < end {
        let tag = i64::from_le_bytes(read(elf, at)?);
        if tag == DT_NULL {
            terminated = true;
            break;
        }
        let Some(slot) = ALLOWED_DT
            .iter()
            .position(|t| *t == tag)
            .and_then(|i| seen.get_mut(i))
        else {
            return Err(image_err(format!(
                "{}: not on the dynamic tag allow-list (it could run image code or load another \
                 library)",
                dt_name(tag)
            )));
        };
        if slot.is_some() {
            return Err(image_err(format!("dynamic tag {tag} appears twice")));
        }
        *slot = Some(u64_at(elf, offset_add(at, 8)?)?);
        at = offset_add(at, 16)?;
    }
    if !terminated {
        return bad("dynamic section is not terminated");
    }
    let value = |tag: i64| {
        ALLOWED_DT
            .iter()
            .position(|t| *t == tag)
            .and_then(|i| seen.get(i).copied().flatten())
    };
    check_relocations(
        elf,
        &loads,
        value(DT_RELA),
        value(DT_RELASZ),
        value(DT_RELAENT),
    )
}

/// Every `DT_RELA` entry must be one of [`ALLOWED_RELOC`].
fn check_relocations(
    elf: &[u8],
    loads: &[LoadSegment],
    rela: Option<u64>,
    relasz: Option<u64>,
    relaent: Option<u64>,
) -> Result<(), BridgeError> {
    let (rela, relasz) = match (rela, relasz) {
        (None, None) if relaent.is_none() => return Ok(()),
        (Some(rela), Some(relasz)) => (rela, relasz),
        _ => {
            return Err(image_err(
                "incomplete relocation table (DT_RELA / DT_RELASZ / DT_RELAENT)",
            ));
        }
    };
    if relaent != Some(RELA_ENTRY as u64) {
        return Err(image_err("DT_RELAENT is not 24"));
    }
    let size = usize_of(relasz)?;
    if size % RELA_ENTRY != 0 {
        return Err(image_err("DT_RELASZ is not a multiple of DT_RELAENT"));
    }
    let start = file_offset(loads, rela, relasz, "relocation table")?;
    if elf.get(start..offset_add(start, size)?).is_none() {
        return Err(image_err("relocation table lies outside the image"));
    }
    for i in 0..size / RELA_ENTRY {
        let entry = offset_add(start, i.saturating_mul(RELA_ENTRY))?;
        let r_info = u64_at(elf, offset_add(entry, 8)?)?;
        // ELF64_R_TYPE: the low 32 bits.
        let kind = (r_info & 0xffff_ffff) as u32;
        if !ALLOWED_RELOC.iter().any(|(t, _)| *t == kind) {
            return Err(image_err(format!(
                "{}: not on the relocation allow-list (it could bind host symbols or run image \
                 code)",
                reloc_name(kind)
            )));
        }
    }
    Ok(())
}

// ---- staging (Linux) --------------------------------------------------------------------------

/// Image staging: sealed memfd, or a private `mkdtemp` directory. Public items exist for the
/// staging tests (`tests/plugin_staging.rs`); they never load anything.
#[cfg(target_os = "linux")]
pub mod stage {
    use std::ffi::{CStr, OsString, c_char, c_int, c_uint, c_void};
    use std::fs::{File, OpenOptions};
    use std::io::Write;
    use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStringExt;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::{Path, PathBuf};

    use crate::{BridgeError, Library};

    const MFD_CLOEXEC: c_uint = 0x0001;
    const MFD_ALLOW_SEALING: c_uint = 0x0002;
    const MFD_EXEC: c_uint = 0x0010;
    const F_ADD_SEALS: c_int = 1033;
    const F_GET_SEALS: c_int = 1034;
    const F_SEAL_SEAL: c_int = 0x0001;
    const F_SEAL_SHRINK: c_int = 0x0002;
    const F_SEAL_GROW: c_int = 0x0004;
    const F_SEAL_WRITE: c_int = 0x0008;
    const EINVAL: i32 = 22;

    /// The seals every memfd image carries before `dlopen`: no write, grow, shrink or further
    /// seal.
    pub const IMAGE_SEALS: c_int = F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL;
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

    /// Writes the image into a fresh memfd and adds [`IMAGE_SEALS`].
    pub(crate) fn sealed_memfd(elf: &[u8]) -> std::io::Result<OwnedFd> {
        let mut file = File::from(memfd()?);
        file.write_all(elf)?;
        // SAFETY: plain fcntl(F_ADD_SEALS, int) on a descriptor we own; no pointers involved.
        if unsafe { fcntl(file.as_raw_fd(), F_ADD_SEALS, IMAGE_SEALS) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(OwnedFd::from(file))
    }

    /// The seals on a memfd (`fcntl(F_GET_SEALS)`).
    ///
    /// # Errors
    /// The `fcntl` error (e.g. `EINVAL` for a descriptor that is not a memfd).
    pub fn seals(fd: BorrowedFd<'_>) -> std::io::Result<c_int> {
        // SAFETY: plain fcntl(F_GET_SEALS) on a descriptor borrowed for the call; no pointers.
        let seals = unsafe { fcntl(fd.as_raw_fd(), F_GET_SEALS) };
        if seals < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(seals)
    }

    /// Writes the image into a sealed memfd ([`sealed_memfd`]) and `dlopen`s it through
    /// `/proc/self/fd/N`. Returns the descriptor, which must stay open while the library is loaded
    /// (see the module docs).
    pub(crate) fn load_memfd(elf: &[u8]) -> Result<(Library, OwnedFd), BridgeError> {
        let fd = sealed_memfd(elf).map_err(io)?;
        let lib = Library::open_staged(Path::new(&format!("/proc/self/fd/{}", fd.as_raw_fd())))?;
        Ok((lib, fd))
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

    /// 24 hex chars (96 bits) from the kernel CSPRNG.
    ///
    /// # Errors
    /// The `getrandom` error. There is no weaker fallback: without the kernel CSPRNG the image is
    /// not staged at all.
    pub fn random_name() -> std::io::Result<String> {
        hex_name(|buf| {
            // SAFETY: `buf` is a valid writable buffer of `buf.len()` bytes for the whole call.
            let n = unsafe { getrandom(buf.as_mut_ptr().cast(), buf.len(), 0) };
            usize::try_from(n).map_err(|_| std::io::Error::last_os_error())
        })
    }

    /// 12 bytes from `fill` (which reports how many bytes it wrote, like `getrandom`) as 24 hex
    /// chars. Retries `EINTR` and short reads; any other error, or a read of 0 bytes, is returned.
    pub(crate) fn hex_name(
        mut fill: impl FnMut(&mut [u8]) -> std::io::Result<usize>,
    ) -> std::io::Result<String> {
        let mut bytes = [0_u8; 12];
        let mut filled = 0;
        while let Some(rest) = bytes.get_mut(filled..).filter(|r| !r.is_empty()) {
            match fill(rest) {
                Ok(0) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "getrandom returned no bytes",
                    ));
                }
                Ok(n) => filled = filled.saturating_add(n.min(rest.len())),
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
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
        let name = format!("{}.so", random_name().map_err(io)?);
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

    use std::io::Write;
    use std::os::fd::AsFd;

    use super::stage::{
        IMAGE_SEALS, PrivateDir, create_image_file, hex_name, make_private_dir, random_name,
        sealed_memfd, seals,
    };
    use super::{AiRulePlugin, check_image};
    use crate::BridgeError;

    const ELOOP: i32 = 40;

    fn scratch() -> PrivateDir {
        make_private_dir(&std::env::temp_dir()).unwrap()
    }

    /// A minimal ELF64 LE `ET_DYN` image for this host: program headers `PT_DYNAMIC` (index 0),
    /// one `PT_LOAD` mapping the whole file at vaddr 0 (index 1), and `extra_phdr_type` if given
    /// (index 2); then a
    /// `DT_RELA` table with one entry per `r_info`, then the dynamic table (`entries`, `DT_NULL`).
    /// `rela_off(..)` gives the table's offset for building `DT_RELA` values.
    fn elf_image(entries: &[(i64, u64)], relocs: &[u64], extra_phdr_type: Option<u32>) -> Vec<u8> {
        let phnum: u16 = if extra_phdr_type.is_some() { 3 } else { 2 };
        let phoff = 64_usize;
        let rela_off = phoff + 56 * usize::from(phnum);
        let dyn_off = rela_off + 24 * relocs.len();
        let dyn_size = 16 * (entries.len() + 1);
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
        e[ph..ph + 4].copy_from_slice(&2_u32.to_le_bytes()); // PT_DYNAMIC
        e[ph + 8..ph + 16].copy_from_slice(&(dyn_off as u64).to_le_bytes()); // p_offset
        e[ph + 16..ph + 24].copy_from_slice(&(dyn_off as u64).to_le_bytes()); // p_vaddr
        e[ph + 32..ph + 40].copy_from_slice(&(dyn_size as u64).to_le_bytes());
        e[ph + 40..ph + 48].copy_from_slice(&(dyn_size as u64).to_le_bytes());
        let ph = phoff + 56;
        let len = e.len() as u64;
        e[ph..ph + 4].copy_from_slice(&1_u32.to_le_bytes()); // PT_LOAD, offset 0, vaddr 0
        e[ph + 32..ph + 40].copy_from_slice(&len.to_le_bytes());
        e[ph + 40..ph + 48].copy_from_slice(&len.to_le_bytes());
        if let Some(t) = extra_phdr_type {
            let ph = phoff + 112;
            e[ph..ph + 4].copy_from_slice(&t.to_le_bytes());
        }
        for (i, info) in relocs.iter().enumerate() {
            let at = rela_off + 24 * i;
            e[at + 8..at + 16].copy_from_slice(&info.to_le_bytes());
        }
        for (i, (tag, val)) in entries.iter().enumerate() {
            let at = dyn_off + 16 * i;
            e[at..at + 8].copy_from_slice(&tag.to_le_bytes());
            e[at + 8..at + 16].copy_from_slice(&val.to_le_bytes());
        }
        e
    }

    /// Offset (= vaddr) of the `DT_RELA` table [`elf_image`] lays out.
    fn rela_off(extra_phdr: bool) -> u64 {
        64 + 56 * if extra_phdr { 3 } else { 2 }
    }

    /// `tags` (value 0) followed by `DT_NULL`, no relocations.
    fn elf_with_dynamic(tags: &[i64], extra_phdr_type: Option<u32>) -> Vec<u8> {
        let entries: Vec<(i64, u64)> = tags.iter().map(|t| (*t, 0)).collect();
        elf_image(&entries, &[], extra_phdr_type)
    }

    /// What the Rul AOT backend emits, with a `DT_RELA` table of the given relocation types.
    fn elf_with_relocs(types: &[u32]) -> Vec<u8> {
        let relocs: Vec<u64> = types
            .iter()
            .map(|t| (3_u64 << 32) | u64::from(*t))
            .collect();
        let entries = [
            (4, 0),
            (5, 0),
            (6, 0),
            (10, 0),
            (11, 24),
            (7, rela_off(false)),
            (8, 24 * relocs.len() as u64),
            (9, 24),
        ];
        elf_image(&entries, &relocs, None)
    }

    #[cfg(target_arch = "x86_64")]
    const RELATIVE: u32 = 8;
    #[cfg(target_arch = "aarch64")]
    const RELATIVE: u32 = 1027;
    #[cfg(target_arch = "x86_64")]
    const REFUSED_RELOCS: [(u32, &str); 4] = [
        (37, "R_X86_64_IRELATIVE"),
        (6, "R_X86_64_GLOB_DAT"),
        (7, "R_X86_64_JUMP_SLOT"),
        (1, "R_X86_64_64"),
    ];
    #[cfg(target_arch = "aarch64")]
    const REFUSED_RELOCS: [(u32, &str); 4] = [
        (1032, "R_AARCH64_IRELATIVE"),
        (1025, "R_AARCH64_GLOB_DAT"),
        (1026, "R_AARCH64_JUMP_SLOT"),
        (257, "R_AARCH64_ABS64"),
    ];

    fn refused(elf: &[u8]) -> String {
        match check_image(elf) {
            Err(BridgeError::Image(why)) => why,
            other => panic!("image must be refused, got {other:?}"),
        }
    }

    #[test]
    fn image_check_accepts_a_plain_shared_object() {
        // DT_HASH, DT_STRTAB, DT_SYMTAB, DT_STRSZ, DT_SYMENT: what the Rul AOT backend emits.
        check_image(&elf_with_dynamic(&[4, 5, 6, 10, 11], None)).unwrap();
        // ... plus a DT_RELA table of NONE / RELATIVE entries.
        check_image(&elf_with_relocs(&[RELATIVE, 0, RELATIVE])).unwrap();
        check_image(&elf_with_relocs(&[])).unwrap();
    }

    /// #149: an allow-list, so tags the old deny-list missed are refused too, by name where known
    /// and by number otherwise.
    #[test]
    fn image_check_refuses_every_dynamic_tag_off_the_allow_list() {
        for (tag, name) in [
            (0x7fff_fffd, "DT_AUXILIARY"),
            (0x7fff_ffff, "DT_FILTER"),
            (15, "DT_RPATH"),
            (29, "DT_RUNPATH"),
            (23, "DT_JMPREL"),
            (17, "DT_REL"),
            (36, "DT_RELR"),
            (22, "DT_TEXTREL"),
            (0x6fff_fef5, "DT_GNU_HASH"),
        ] {
            let why = refused(&elf_with_dynamic(&[4, tag], None));
            assert!(
                why.contains(name) && why.contains("allow-list"),
                "{name}: {why}"
            );
        }
        for unknown in [2_i64, 0x6000_000d, 0x7000_0001, -1, i64::MAX] {
            let why = refused(&elf_with_dynamic(&[4, unknown], None));
            assert!(
                why.contains(&format!("{unknown:#x}")),
                "{unknown:#x}: {why}"
            );
        }
        assert!(refused(&elf_with_dynamic(&[4, 5, 4], None)).contains("twice"));
    }

    /// #149: only NONE / RELATIVE relocations; IRELATIVE (runs an ifunc resolver inside dlopen)
    /// and symbol bindings are refused wherever they sit in the table.
    #[test]
    fn image_check_refuses_relocations_off_the_allow_list() {
        for (kind, name) in REFUSED_RELOCS {
            for table in [
                vec![kind],
                vec![RELATIVE, RELATIVE, kind],
                vec![kind, RELATIVE],
            ] {
                let why = refused(&elf_with_relocs(&table));
                assert!(
                    why.contains(name) && why.contains("allow-list"),
                    "{name}: {why}"
                );
            }
        }
        assert!(refused(&elf_with_relocs(&[4242])).contains("relocation type 4242"));
    }

    #[test]
    fn image_check_refuses_malformed_relocation_tables() {
        let off = rela_off(false);
        let one = (1_u64 << 32) | u64::from(RELATIVE);
        let cases: [(&[(i64, u64)], &str); 6] = [
            (&[(7, off)], "incomplete"),
            (&[(8, 24), (9, 24)], "incomplete"),
            (&[(9, 24)], "incomplete"),
            (&[(7, off), (8, 24)], "DT_RELAENT"),
            (&[(7, off), (8, 25), (9, 24)], "multiple"),
            (&[(7, off), (8, 24), (9, 16)], "DT_RELAENT"),
        ];
        for (entries, want) in cases {
            let why = refused(&elf_image(entries, &[one], None));
            assert!(why.contains(want), "{entries:?}: {why}");
        }
        // Table outside every PT_LOAD, or running past the end of the file.
        for (rela, size) in [(1 << 40, 24), (off, 24 * 1000), (u64::MAX - 8, 24)] {
            let entries = [(7, rela), (8, size), (9, 24)];
            let why = refused(&elf_image(&entries, &[one], None));
            assert!(why.contains("outside"), "{rela:#x}+{size}: {why}");
        }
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
        // DT_STRTAB in place of DT_NULL: allowed and not a duplicate, so only
        // the missing terminator can refuse it.
        unterminated[len - 16..len - 8].copy_from_slice(&5_i64.to_le_bytes());
        assert!(refused(&unterminated).contains("not terminated"));
        let mut wide = good.clone();
        wide[54..56].copy_from_slice(&64_u16.to_le_bytes()); // e_phentsize glibc would refuse
        assert!(refused(&wide).contains("program header size"));
        let mut huge = good;
        huge[56..58].copy_from_slice(&u16::MAX.to_le_bytes());
        let _ = refused(&huge);
    }

    /// Program header field offsets inside an `Elf64_Phdr`.
    const P_OFFSET: usize = 8;
    const P_VADDR: usize = 16;
    const P_FILESZ: usize = 32;
    const P_MEMSZ: usize = 40;

    /// Writes field `field` of program header `index` (as laid out by [`elf_image`]).
    fn set_phdr(e: &mut [u8], index: usize, field: usize, value: u64) {
        let at = 64 + 56 * index + field;
        e[at..at + 8].copy_from_slice(&value.to_le_bytes());
    }

    /// Appends `entries` + `DT_NULL` at the end of the file; returns (offset, size).
    fn append_dynamic(e: &mut Vec<u8>, entries: &[(i64, u64)]) -> (u64, u64) {
        let off = e.len() as u64;
        for (tag, val) in entries.iter().chain(&[(0, 0)]) {
            e.extend_from_slice(&tag.to_le_bytes());
            e.extend_from_slice(&val.to_le_bytes());
        }
        (off, e.len() as u64 - off)
    }

    /// QA #150 PoC: the loader reads the dynamic table at `PT_DYNAMIC.p_vaddr`. An image whose
    /// real table (here `DT_NEEDED` + `DT_INIT`) sits at `p_vaddr` while `p_offset` / `p_filesz`
    /// point at a clean allow-listed table appended at the end of the file (outside every
    /// `PT_LOAD`) passed the old check, and `dlopen` then ran the image's constructor. The
    /// real-`.so` version of this runs end to end in `tests/image_check_loader.rs`.
    #[test]
    fn image_check_reads_the_dynamic_table_at_p_vaddr() {
        // Same size as the clean table below, so only the p_offset / p_vaddr split differs.
        let real = elf_with_dynamic(&[4, 5, 6, 1, 12], None);
        assert!(refused(&real).contains("DT_NEEDED"));
        let clean = [(4, 0), (5, 0), (6, 0), (10, 0), (11, 24)];

        // The PoC: p_offset / p_filesz to the appended clean table, p_vaddr left on the real one.
        let mut poc = real.clone();
        let (fake_off, fake_size) = append_dynamic(&mut poc, &clean);
        set_phdr(&mut poc, 0, P_OFFSET, fake_off);
        set_phdr(&mut poc, 0, P_FILESZ, fake_size);
        let why = refused(&poc);
        assert!(why.contains("p_offset") && why.contains("p_vaddr"), "{why}");

        // Same with the clean table inside the PT_LOAD: still two tables, still refused.
        let mut inside = poc.clone();
        let len = inside.len() as u64;
        set_phdr(&mut inside, 1, P_FILESZ, len);
        set_phdr(&mut inside, 1, P_MEMSZ, len);
        let why = refused(&inside);
        assert!(why.contains("p_offset"), "{why}");

        // Both fields on the appended table: the loader could not map it, so refused too.
        let mut outside = poc;
        set_phdr(&mut outside, 0, P_VADDR, fake_off);
        let why = refused(&outside);
        assert!(why.contains("dynamic section lies outside"), "{why}");

        // p_vaddr inside the clean, in-segment table and p_offset agreeing with it: accepted,
        // because that is the table the loader reads.
        let mut moved = inside;
        set_phdr(&mut moved, 0, P_VADDR, fake_off);
        check_image(&moved).unwrap();

        // One PT_DYNAMIC only (glibc would take the last).
        let two = elf_with_dynamic(&[4], Some(2));
        assert!(refused(&two).contains("more than one PT_DYNAMIC"));
    }

    /// QA #150 (secondary): `file_offset` takes the first `PT_LOAD` covering an address while
    /// the loader's later `MAP_FIXED` mapping wins. Overlapping, unordered or page-sharing
    /// segments with different file bytes are refused; separate pages are fine.
    #[test]
    fn image_check_refuses_ambiguous_load_segments() {
        let base = elf_with_dynamic(&[4, 5], Some(1)); // second PT_LOAD at index 2
        let len = base.len() as u64;
        let second = |vaddr: u64, offset: u64, filesz: u64, memsz: u64| {
            let mut e = base.clone();
            set_phdr(&mut e, 2, P_OFFSET, offset);
            set_phdr(&mut e, 2, P_VADDR, vaddr);
            set_phdr(&mut e, 2, P_FILESZ, filesz);
            set_phdr(&mut e, 2, P_MEMSZ, memsz);
            e
        };
        // Second segment remaps vaddr 0.. from another offset: the dynamic table the loader sees
        // would come from it, not from the first.
        let why = refused(&second(0, 0x40, len - 0x40, len - 0x40));
        assert!(why.contains("overlap"), "{why}");
        let why = refused(&second(len / 2, 0, 16, 16));
        assert!(why.contains("overlap"), "{why}");
        // A segment ordered before the first one.
        let mut unordered = second(0x2_0000, 0, 16, 16);
        set_phdr(&mut unordered, 1, P_VADDR, 0x3_0000);
        set_phdr(&mut unordered, 0, P_VADDR, 0x3_0000 + 64 + 56 * 3);
        assert!(refused(&unordered).contains("ascending"));
        // Disjoint but in the same page (len + 0x100 < 4 KiB), with different file bytes.
        let why = refused(&second(len + 0x100, 0, 16, 16));
        assert!(why.contains("share a page"), "{why}");
        // Same page, same file bytes (Rul x86_64 layout, vaddr == offset): fine.
        check_image(&second(len, len, 0, 16)).unwrap();
        // Next 64 KiB page, any file bytes (Rul aarch64 layout): fine.
        check_image(&second(0x1_0000, 0, 16, 16)).unwrap();
        // p_filesz > p_memsz, or a segment wrapping the address space.
        assert!(refused(&second(0x1_0000, 0, 32, 16)).contains("p_memsz"));
        assert!(refused(&second(u64::MAX - 8, 0, 16, 16)).contains("wraps"));
        // No PT_LOAD at all (both turned into PT_GNU_STACK).
        let mut none = base.clone();
        for index in [1, 2] {
            let at = 64 + 56 * index;
            none[at..at + 4].copy_from_slice(&0x6474_e551_u32.to_le_bytes());
        }
        assert!(refused(&none).contains("PT_LOAD"));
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
        let (a, b) = (random_name().unwrap(), random_name().unwrap());
        assert_eq!(a.len(), 24);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    /// #149: when the CSPRNG fails there is an error, never a weaker name.
    #[test]
    fn image_name_fails_closed_when_getrandom_fails() {
        const ENOSYS: i32 = 38;
        let err = hex_name(|_| Err(std::io::Error::from_raw_os_error(ENOSYS))).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(ENOSYS));
        let err = hex_name(|_| Ok(0)).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::UnexpectedEof);
        // A failure after a partial read is still a failure.
        let mut calls = 0;
        let err = hex_name(|buf| {
            calls += 1;
            if calls == 1 {
                buf[..5].fill(0xab);
                Ok(5)
            } else {
                Err(std::io::Error::from(std::io::ErrorKind::PermissionDenied))
            }
        })
        .unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::PermissionDenied);
        // EINTR is retried and short reads are completed, so the name is whole.
        let mut calls = 0;
        let name = hex_name(|buf| {
            calls += 1;
            match calls {
                1 => Err(std::io::Error::from(std::io::ErrorKind::Interrupted)),
                2 => {
                    buf[..4].fill(0x01);
                    Ok(4)
                }
                _ => {
                    buf.fill(0x02);
                    Ok(buf.len())
                }
            }
        })
        .unwrap();
        assert_eq!(name, format!("{}{}", "01".repeat(4), "02".repeat(8)));
    }

    /// #149: the memfd a plugin image is staged in carries every seal (`F_SEAL_SEAL` included, so
    /// none can be added or removed) and they hold: no write, grow or shrink. `F_GET_SEALS`
    /// regression for the memfd load path; the harness checks the same on loaded plugins through
    /// `AiRulePlugin::memfd_seals`.
    #[test]
    fn staged_memfd_is_sealed() {
        use std::os::fd::AsRawFd;
        let image = b"\x7fELF image bytes";
        let fd = sealed_memfd(image).unwrap();
        assert_eq!(seals(fd.as_fd()).unwrap(), IMAGE_SEALS);
        assert_eq!(IMAGE_SEALS, 0x000f, "SEAL | SHRINK | GROW | WRITE");
        let mut file = std::fs::File::from(fd.try_clone().unwrap());
        assert!(file.write_all(b"x").is_err(), "write after F_SEAL_WRITE");
        assert!(file.set_len(1 << 20).is_err(), "grow after F_SEAL_GROW");
        assert!(file.set_len(1).is_err(), "shrink after F_SEAL_SHRINK");
        let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
        assert_eq!(std::fs::read(path).unwrap(), image);
        assert_eq!(seals(fd.as_fd()).unwrap(), IMAGE_SEALS);
    }
}
