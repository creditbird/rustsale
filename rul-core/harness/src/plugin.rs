//! In-process hot compile (`.rls` → verified `ET_DYN` image) of Rul AI rule plugins, and their
//! typed calls through `native/abi_bridge`.
//!
//! This crate has no `unsafe` (`unsafe_code = "deny"`, no exceptions). Staging the image and every
//! FFI call live in `abi_bridge::AiRulePlugin`, the one crate of RustSale v4 allowed `unsafe`.
//! Safety rests on three facts, all established before any machine code exists:
//!
//! * the plugin is `cap NONE` (no syscalls, FFI, threads, recursion or unbounded loops),
//! * every export follows the Section 5d (RLFX v1) convention (scalars by value, buffers as
//!   `*const rul_slice_t`, result as `rul_abi_result_t` in registers) and the export prologue
//!   validates every slice length against its `region_decl`, returning a negative status instead
//!   of touching memory out of range; runtime faults come back as status 70..76, and
//! * the host only ever calls the two AI rule exports, through the C signatures pinned in
//!   `abi_bridge` (and declared in `rul-core/abi/rustsale_core.h`), and only after
//!   [`compile_ai_rule_plugin`] checked that the plugin declares exactly those signatures:
//!   [`CompiledPlugin::load`] refuses any other image. There is no public "call any symbol with
//!   any signature" API.
//!
//! `abi_bridge` loads images from an anonymous, sealed `memfd` kept open until the plugin is
//! dropped (no file on any filesystem, no name to guess, immutable before `dlopen`). Only if the
//! kernel refuses an executable memfd does the image go to a fresh `mkdtemp` directory (0700)
//! under a random name, created with `O_CREAT | O_EXCL | O_NOFOLLOW` (0600), and removed right
//! after `dlopen`. It also refuses an image with `PT_INTERP`, `DT_NEEDED` or load-time code.

use std::path::Path;
use std::time::Instant;

use abi_bridge::{AbiResult, AiRulePlugin, BridgeError};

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

/// `rul_abi_result_t` returned by every Rul C-ABI export (as `abi_bridge::AbiResult` hands it over).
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
    /// I/O outside the loader.
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// `abi_bridge` refused the image, could not stage or `dlopen` it, or an export is missing.
    #[error("load plugin: {0}")]
    Load(BridgeError),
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

impl From<AbiResult> for RulAbiResult {
    fn from(r: AbiResult) -> Self {
        Self {
            status: r.status,
            reserved: r.reserved,
            bits: r.bits,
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

/// Where a loaded image lives (see `abi_bridge::ImageBacking`).
pub use abi_bridge::ImageBacking;

fn load_error(e: BridgeError) -> PluginError {
    match e {
        BridgeError::UnsupportedHost => PluginError::UnsupportedHost,
        other => PluginError::Load(other),
    }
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

    /// Loads the image from a sealed `memfd` kept open until the plugin is dropped. If the
    /// kernel cannot provide an executable memfd, falls back to a private `mkdtemp` directory
    /// under [`std::env::temp_dir`]. Nothing is left on disk either way.
    ///
    /// # Errors
    /// [`PluginError::ExportSignature`] if the image was not built by [`compile_ai_rule_plugin`],
    /// [`PluginError::Load`] when `abi_bridge` refuses or cannot load it,
    /// [`PluginError::UnsupportedHost`] outside Linux.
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
        self.require_ai_rule_abi()?;
        let plugin = AiRulePlugin::load_image(&self.elf, fallback_base).map_err(load_error)?;
        Ok(LoadedPlugin { plugin })
    }

    /// Loads through the private-directory fallback only (hosts without `memfd_create`, tests).
    ///
    /// # Errors
    /// See [`CompiledPlugin::load`].
    pub fn load_from_private_dir(&self, base: &Path) -> Result<LoadedPlugin, PluginError> {
        self.require_ai_rule_abi()?;
        let plugin =
            AiRulePlugin::load_image_from_private_dir(&self.elf, base).map_err(load_error)?;
        Ok(LoadedPlugin { plugin })
    }

    /// The bridge resolves the AI rule exports with pinned C signatures; only an image whose
    /// program declared exactly those signatures may be handed to it.
    fn require_ai_rule_abi(&self) -> Result<(), PluginError> {
        if self.ai_rule_abi {
            return Ok(());
        }
        Err(PluginError::ExportSignature {
            sym: SYM_CLASSIFY,
            reason: "image was not compiled with compile_ai_rule_plugin".to_owned(),
        })
    }

    /// Raw ELF bytes (unit tests: drive `abi_bridge` directly).
    #[cfg(test)]
    pub(crate) fn elf(&self) -> &[u8] {
        &self.elf
    }
}

/// A loaded AI rule plugin. The only calls are the two AI rule exports, each through the fixed
/// signature `abi_bridge` pins and [`compile_ai_rule_plugin`] verified against the plugin's
/// declaration.
#[derive(Debug)]
pub struct LoadedPlugin {
    plugin: AiRulePlugin,
}

impl LoadedPlugin {
    /// How the image was staged for `dlopen`.
    #[must_use]
    pub fn backing(&self) -> ImageBacking {
        self.plugin.backing()
    }

    /// The seals on the memfd holding the image (`F_GET_SEALS`, read now); `None` for the
    /// private-directory fallback. A memfd image always carries
    /// `abi_bridge::plugin::stage::IMAGE_SEALS`.
    #[must_use]
    pub fn memfd_seals(&self) -> Option<std::io::Result<i32>> {
        self.plugin.memfd_seals()
    }

    /// Calls `rul_ai_classify_intent(buf_ro text) -> i64`.
    ///
    /// # Errors
    /// [`PluginError::Load`] for a buffer the C ABI cannot describe. A trap or argument error
    /// is data in the returned [`RulAbiResult`] (see [`RulAbiResult::ok_bits`]).
    pub fn classify_intent(&self, text: &[u8]) -> Result<RulAbiResult, PluginError> {
        Ok(self
            .plugin
            .classify_intent(text)
            .map_err(load_error)?
            .into())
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
        Ok(self
            .plugin
            .policy_decide(lower, unaccented, ctx, confidence, min_confidence)
            .map_err(load_error)?
            .into())
    }
}

#[cfg(test)]
#[path = "plugin_tests.rs"]
mod tests;
