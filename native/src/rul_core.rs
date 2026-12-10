//! `RulCore`: the NSH module over the Verified Rul core (`librustsale_core`).
//!
//! The C contract is `rul-core/abi/rustsale_core.h`; the dynamic loading and every `unsafe` block
//! live in the `abi_bridge` crate, whose `CoreLib` exposes one typed method per export (symbol names
//! and C signatures are pinned there, so nothing here can call a symbol with the wrong shape).
//! The shipped core has no trap probes: `RulCore.selfTest` opens the test-only `librustsale_probe`
//! beside it, and only where a caller may choose libraries (debug builds, `RUSTSALE_DEMO=1`). This
//! file turns the three failure classes (trap, ABI error, bridge error) into `CoreApiError`s
//! with stable codes, and keeps the loaded library behind a `Mutex` because the contract allows one
//! caller at a time per handle.

use crate::error::CoreApiError;
use abi_bridge::{AbiResult, BridgeError, CoreLib, Outcome, ProbeLib, SUPPORTED_ABI_VERSION};
use nsh_core::JsonValue;
use nsh_core::prelude::*;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

/// `RUSTSALE_CORE_ABI_VERSION` in `rustsale_core.h`. A library with another version is refused.
pub(crate) const ABI_VERSION: i64 = SUPPORTED_ABI_VERSION;
/// The variable that names the library when `RulCore.load` gets no path. Honoured only in debug
/// builds and under `RUSTSALE_DEMO=1` (see [`library_path`]).
const LIB_ENV: &str = "RUSTSALE_RUL_CORE_LIB";
/// The variable that names the test-only probe library (default: beside the core).
const PROBE_ENV: &str = "RUSTSALE_RUL_PROBE_LIB";
/// File name of the library packaged beside the executable.
const PACKAGED_LIB: &str = if cfg!(windows) {
    "rustsale_core.dll"
} else if cfg!(target_os = "macos") {
    "librustsale_core.dylib"
} else {
    "librustsale_core.so"
};
/// Largest request the conversation exports take (`json_tape` parse limit, `docs/v4/CONVERSATIONS.md`).
const CONV_REQUEST_MAX: usize = 512 * 1024;
/// First output buffer of a conversation call: most answers fit, so one page rarely allocates more.
const CONV_OUT_FIRST: usize = 64 * 1024;
/// `RUSTSALE_BUF_MAX`: the largest buffer the ABI accepts, used for the single retry.
const CONV_OUT_MAX: usize = 1_000_000;
/// `RUSTSALE_E_INVALID_REQUEST`, `RUSTSALE_E_OUT_TOO_SMALL`, `RUSTSALE_E_UNSUPPORTED` (`rustsale_core.h`).
const E_INVALID_REQUEST: i64 = -100;
const E_OUT_TOO_SMALL: i64 = -102;
const E_UNSUPPORTED: i64 = -104;
/// Largest integer a JS number holds exactly (2^53 - 1).
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;

static CORE: Mutex<Option<CoreLib>> = Mutex::new(None);

/// Why a call into the Rul core did not produce a value.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub(crate) enum RulError {
    /// The export trapped; the landing pad isolated it (`70..=76`).
    #[error("the Rul core trapped with status {0} and was isolated")]
    Trap(i32),
    /// The ABI prologue refused the arguments (`status < 0`).
    #[error("the Rul core refused the call arguments (status {0})")]
    Abi(i32),
    /// The library could not be opened or lacks the export.
    #[error("{0}")]
    Bridge(BridgeError),
    /// The library reports another ABI version than this host speaks.
    #[error("rustsale_core ABI version {found} is not supported (host speaks {ABI_VERSION})")]
    Version {
        /// Version the library returned.
        found: i64,
    },
}

impl From<BridgeError> for RulError {
    fn from(error: BridgeError) -> Self {
        Self::Bridge(error)
    }
}

impl From<RulError> for CoreApiError {
    fn from(error: RulError) -> Self {
        match error {
            RulError::Trap(status) => Self::new("rul_trap", format!("Rul trap {status}, isolated")),
            RulError::Abi(status) => Self::invalid(format!("Rul ABI argument error {status}")),
            RulError::Bridge(e) => Self::new("unavailable", e.to_string()),
            RulError::Version { found } => Self::new(
                "unavailable",
                format!("rustsale_core ABI version {found}, host speaks {ABI_VERSION}"),
            ),
        }
    }
}

/// The value of a finished call, or the reason it has none.
fn value(result: AbiResult) -> Result<i64, RulError> {
    match result.outcome() {
        Outcome::Value(v) => Ok(v),
        Outcome::Trap(status) => Err(RulError::Trap(status)),
        Outcome::AbiError(status) => Err(RulError::Abi(status)),
    }
}

/// Typed view of an open library: one method per export of `rustsale_core.h`.
pub(crate) struct Api<'a>(pub(crate) &'a CoreLib);

impl Api<'_> {
    pub(crate) fn abi_version(&self) -> Result<i64, RulError> {
        value(self.0.abi_version())
    }

    pub(crate) fn ping(&self, token: i64) -> Result<i64, RulError> {
        value(self.0.ping(token))
    }

    /// Copies `min(input, out)` bytes into `out` and returns the count.
    pub(crate) fn buf_echo(&self, input: &[u8], out: &mut [u8]) -> Result<i64, RulError> {
        value(self.0.buf_echo(input, out)?)
    }

    /// `rustsale_conv_util`: bytes written, or a negative `RUSTSALE_E_*` code.
    pub(crate) fn conv_util(&self, request: &[u8], out: &mut [u8]) -> Result<i64, RulError> {
        value(self.0.conv_util(request, out)?)
    }

    /// `rustsale_conv_normalize`: bytes written, or a negative `RUSTSALE_E_*` code.
    pub(crate) fn conv_normalize(&self, request: &[u8], out: &mut [u8]) -> Result<i64, RulError> {
        value(self.0.conv_normalize(request, out)?)
    }
}

/// Typed view of the test-only probe library: one probe per trap 70..=76.
pub(crate) struct Probes<'a>(pub(crate) &'a ProbeLib);

impl Probes<'_> {
    pub(crate) fn assert_nan(&self) -> Result<i64, RulError> {
        // `ret=f64`: the status is what matters; the value is read through `outcome` only on success.
        value(self.0.trap_assert(f64::NAN))
    }

    pub(crate) fn oob(&self, input: &[u8], idx: i64) -> Result<i64, RulError> {
        value(self.0.trap_oob(input, idx)?)
    }

    pub(crate) fn div(&self, a: i64, b: i64) -> Result<i64, RulError> {
        value(self.0.trap_div(a, b))
    }

    pub(crate) fn cast(&self, x: f64) -> Result<i64, RulError> {
        value(self.0.trap_cast(x))
    }

    pub(crate) fn region(&self, n: i64) -> Result<i64, RulError> {
        value(self.0.trap_region(n))
    }

    pub(crate) fn stack(&self, n: i64) -> Result<i64, RulError> {
        value(self.0.trap_stack(n))
    }

    pub(crate) fn indirect(&self, idx: i64) -> Result<i64, RulError> {
        value(self.0.trap_indirect(idx))
    }
}

/// Where the probe library is: `RUSTSALE_RUL_PROBE_LIB`, else beside the core with `rustsale_core`
/// replaced by `rustsale_probe` in the file name.
fn probe_library_path(core: &std::path::Path) -> Option<PathBuf> {
    if let Some(explicit) = std::env::var_os(PROBE_ENV).filter(|p| !p.is_empty()) {
        return Some(PathBuf::from(explicit));
    }
    let name = core.file_name()?.to_str()?;
    name.contains("rustsale_core")
        .then(|| core.with_file_name(name.replace("rustsale_core", "rustsale_probe")))
}

/// Opens the test-only probe library beside `core`. Refused in a release build without
/// `RUSTSALE_DEMO=1`: the probes are not shipped and opening a library runs its load-time code.
pub(crate) fn open_probes(core: &std::path::Path) -> Result<ProbeLib, CoreApiError> {
    if !caller_may_choose_library() {
        return Err(CoreApiError::new(
            "unavailable",
            "trap probes are test-only and not shipped in release builds",
        ));
    }
    let path = probe_library_path(core).ok_or_else(|| {
        CoreApiError::new(
            "unavailable",
            format!("set {PROBE_ENV}: no probe library name can be derived from the core path"),
        )
    })?;
    ProbeLib::open(&path).map_err(|e| CoreApiError::new("unavailable", e.to_string()))
}

/// Opens `path`: resolves every export and refuses a library with another ABI version.
pub(crate) fn open_checked(path: &std::path::Path) -> Result<CoreLib, RulError> {
    match CoreLib::open(path) {
        Ok(lib) => Ok(lib),
        Err(BridgeError::AbiVersion { found }) => Err(RulError::Version { found }),
        Err(other) => Err(RulError::Bridge(other)),
    }
}

/// Runs `f` on the loaded library, or fails with `unavailable` when `RulCore.load` was not called.
fn with_lib<T, E: Into<CoreApiError>>(
    f: impl FnOnce(&Api<'_>) -> Result<T, E>,
) -> Result<T, CoreApiError> {
    let guard = CORE.lock().unwrap_or_else(PoisonError::into_inner);
    let lib = guard.as_ref().ok_or_else(|| {
        CoreApiError::new(
            "unavailable",
            "the Rul core is not loaded: call RulCore.load() first",
        )
    })?;
    f(&Api(lib)).map_err(Into::into)
}

/// Which conversation export a call goes to.
#[derive(Clone, Copy)]
enum ConvExport {
    Util,
    Normalize,
}

/// Runs `call` with a 64 KiB output buffer; on `RUSTSALE_E_OUT_TOO_SMALL` runs it once more with the
/// largest buffer the ABI allows. Returns the bytes the export wrote. Page-shaped commands bound the
/// page size so the answer fits the larger buffer; if it still does not, the error is `out_too_small`.
fn call_with_one_retry(
    mut call: impl FnMut(&mut [u8]) -> Result<i64, RulError>,
) -> Result<Vec<u8>, CoreApiError> {
    for capacity in [CONV_OUT_FIRST, CONV_OUT_MAX] {
        let mut out = vec![0_u8; capacity];
        let bits = call(&mut out)?;
        if bits == E_OUT_TOO_SMALL {
            continue;
        }
        return match usize::try_from(bits) {
            Ok(written) => {
                out.truncate(written);
                Ok(out)
            }
            Err(_) => Err(app_error(bits)),
        };
    }
    Err(CoreApiError::new(
        "out_too_small",
        format!("the Rul answer is larger than {CONV_OUT_MAX} bytes: ask for a smaller page"),
    ))
}

/// A negative `RUSTSALE_E_*` code as the error TSX sees.
fn app_error(code: i64) -> CoreApiError {
    match code {
        E_INVALID_REQUEST => CoreApiError::invalid("the Rul core refused the request (-100)"),
        E_UNSUPPORTED => CoreApiError::new(
            "unsupported",
            "the Rul core does not support this op (-104)",
        ),
        other => CoreApiError::internal(format!("the Rul core returned error code {other}")),
    }
}

/// Encodes `request`, calls the export and decodes the JSON answer.
fn conv(export: ConvExport, request: &JsonValue) -> Result<JsonValue, CoreApiError> {
    let bytes = serde_json::to_vec(request)
        .map_err(|e| CoreApiError::invalid(format!("cannot encode the request: {e}")))?;
    if bytes.len() > CONV_REQUEST_MAX {
        return Err(CoreApiError::invalid(format!(
            "the request is larger than {CONV_REQUEST_MAX} bytes"
        )));
    }
    let answer = with_lib(|api| {
        call_with_one_retry(|out| match export {
            ConvExport::Util => api.conv_util(&bytes, out),
            ConvExport::Normalize => api.conv_normalize(&bytes, out),
        })
    })?;
    serde_json::from_slice(&answer)
        .map_err(|e| CoreApiError::internal(format!("the Rul answer is not JSON: {e}")))
}

/// Runs a conversation export on a blocking thread, off the engine (UI) thread.
async fn conv_off_ui(export: ConvExport, request: JsonValue) -> Result<JsonValue, JsError> {
    let joined = blocking(move || conv(export, &request)).await;
    joined
        .map_err(|e| CoreApiError::internal(format!("background task failed: {e}")))?
        .map_err(JsError::from)
}

/// A JS number that is a whole number a Rul `i64` argument can carry.
fn whole_number(x: f64) -> Result<i64, CoreApiError> {
    if x.is_finite() && x.fract() == 0.0 && x.abs() <= MAX_SAFE_INT {
        // Checked above: finite, whole and below 2^53, so the cast is exact.
        Ok(x as i64)
    } else {
        Err(CoreApiError::invalid("expected a whole number below 2^53"))
    }
}

/// Whether a caller may choose the library: debug builds (dev, `nsh test`) and `RUSTSALE_DEMO=1`.
/// A release build loads only the library packaged beside the executable, because opening a
/// library runs its load-time code.
fn caller_may_choose_library() -> bool {
    cfg!(debug_assertions) || std::env::var_os("RUSTSALE_DEMO").is_some_and(|v| v == "1")
}

fn packaged_library() -> Result<PathBuf, CoreApiError> {
    let exe = std::env::current_exe().map_err(|e| {
        CoreApiError::new("unavailable", format!("cannot locate the executable: {e}"))
    })?;
    let dir = exe.parent().ok_or_else(|| {
        CoreApiError::new("unavailable", "the executable has no parent directory")
    })?;
    Ok(dir.join(PACKAGED_LIB))
}

fn library_path(path: Option<String>) -> Result<PathBuf, CoreApiError> {
    if caller_may_choose_library() {
        let explicit = path.filter(|p| !p.trim().is_empty());
        let chosen =
            explicit.or_else(|| std::env::var(LIB_ENV).ok().filter(|p| !p.trim().is_empty()));
        if let Some(chosen) = chosen {
            return Ok(PathBuf::from(chosen));
        }
    }
    packaged_library()
}

/// Loads the library and checks its ABI version; the answer is `{ path, abiVersion }`.
fn load(path: Option<String>) -> Result<JsonValue, CoreApiError> {
    let path = library_path(path)?;
    let lib = open_checked(&path).map_err(CoreApiError::from)?;
    let shown = path.display().to_string();
    *CORE.lock().unwrap_or_else(PoisonError::into_inner) = Some(lib);
    Ok(serde_json::json!({ "path": shown, "abiVersion": ABI_VERSION }))
}

/// The host-survives-a-trap proof: every probe (70..=76, from the test-only probe library) must
/// come back as a trap status, and the core must still answer afterwards.
fn self_test() -> Result<JsonValue, CoreApiError> {
    let guard = CORE.lock().unwrap_or_else(PoisonError::into_inner);
    let lib = guard.as_ref().ok_or_else(|| {
        CoreApiError::new(
            "unavailable",
            "the Rul core is not loaded: call RulCore.load() first",
        )
    })?;
    let probe_lib = open_probes(lib.path())?;
    let (api, probes) = (Api(lib), Probes(&probe_lib));
    let report = (|| {
        let ping = api.ping(20)?;
        let mut out = [0_u8; 16];
        let echoed = api.buf_echo(b"rustsale-v4", &mut out)?;
        let mut traps = Vec::new();
        let mut record = |probe: &str, result: Result<i64, RulError>| {
            let status = match result {
                Err(RulError::Trap(status)) => status,
                Ok(_) => 0,
                Err(RulError::Abi(status)) => status,
                Err(_) => -1000,
            };
            traps.push(serde_json::json!({ "probe": probe, "status": status }));
        };
        record("assert_nan", probes.assert_nan());
        record("oob", probes.oob(b"abc", 99));
        record("div0", probes.div(7, 0));
        record("cast_nan", probes.cast(f64::NAN));
        record("region_grow", probes.region(17));
        record("stack", probes.stack(0));
        record("indirect", probes.indirect(1));
        let alive = api.ping(1)?;
        Ok::<_, RulError>(serde_json::json!({
            "abiVersion": api.abi_version()?,
            "ping": ping,
            "echoedBytes": echoed,
            "traps": traps,
            "aliveAfterTraps": alive == 3,
        }))
    })();
    Ok(report?)
}

/// The Verified Rul v1.2 core (`librustsale_core`), reached through the C-ABI bridge.
#[module]
pub struct RulCore;

#[module]
impl RulCore {
    /// Loads `librustsale_core`, checks its ABI version and resolves `{ path, abiVersion }`. Debug
    /// builds and `RUSTSALE_DEMO=1` honour `path` or the `RUSTSALE_RUL_CORE_LIB` variable; a release
    /// build ignores both and loads the library packaged beside the executable. Rejects with
    /// `unavailable` when the library cannot be opened or has another version.
    pub fn load(path: Option<String>) -> Result<JsonValue, JsError> {
        Ok(load(path)?)
    }

    /// Calls the Rul export `rustsale_core_ping` (token * 2 + 1) and resolves the result. Rejects with
    /// `unavailable` before `RulCore.load` and with `invalid_request` for a non-integer token.
    pub fn ping(token: f64) -> Result<f64, JsError> {
        let token = whole_number(token)?;
        let answer = with_lib(|api| api.ping(token))?;
        // Answers for safe-integer tokens stay far below 2^53, so the cast is exact.
        Ok(answer as f64)
    }

    /// Calls the Rul export `rustsale_conv_util` (phone / E.164 / JID helpers, MIME and reaction,
    /// channel parse, channel-set filter; see `docs/v4/CONVERSATIONS.md`) with `request`
    /// `{ op, nowMs?, input }` and resolves the JSON answer. Runs off the UI thread. Rejects with
    /// `invalid_request` (bad request, above 512 KiB), `unsupported` (unknown op), `out_too_small`
    /// (answer above 1,000,000 bytes) and `unavailable` before `RulCore.load`.
    pub async fn conv_util(request: JsonValue) -> Result<JsonValue, JsError> {
        conv_off_ui(ConvExport::Util, request).await
    }

    /// Calls the Rul export `rustsale_conv_normalize` with `request` `{ channel, ... }` (Zalo,
    /// WhatsApp or one Messenger batch) and resolves the unified message(s). Same errors and
    /// threading as `RulCore.convUtil`.
    pub async fn conv_normalize(request: JsonValue) -> Result<JsonValue, JsError> {
        conv_off_ui(ConvExport::Normalize, request).await
    }

    /// Runs the host-survives-a-trap check: calls the seven deliberately trapping exports of the
    /// test-only probe library (one per trap 70..=76) and resolves
    /// `{ abiVersion, ping, echoedBytes, traps: [{ probe, status }], aliveAfterTraps }`.
    /// `aliveAfterTraps` is true when the core still answers afterwards. Rejects with `unavailable`
    /// in a release build without `RUSTSALE_DEMO=1` (the probes are not shipped) or when the probe
    /// library is missing.
    pub fn self_test() -> Result<JsonValue, JsError> {
        Ok(self_test()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_numbers_only() {
        assert_eq!(whole_number(41.0).ok(), Some(41));
        assert_eq!(whole_number(-7.0).ok(), Some(-7));
        assert!(whole_number(1.5).is_err());
        assert!(whole_number(f64::NAN).is_err());
        assert!(whole_number(f64::INFINITY).is_err());
        assert!(whole_number(9_007_199_254_740_993.0).is_err());
    }

    #[test]
    fn rul_errors_map_to_stable_codes() {
        assert_eq!(CoreApiError::from(RulError::Trap(72)).code, "rul_trap");
        assert_eq!(
            CoreApiError::from(RulError::Abi(-4)).code,
            "invalid_request"
        );
        assert_eq!(
            CoreApiError::from(RulError::Version { found: 9 }).code,
            "unavailable"
        );
    }

    #[test]
    fn the_shipped_core_is_not_a_probe_library() -> Result<(), Box<dyn std::error::Error>> {
        let Some(path) = std::env::var_os(LIB_ENV) else {
            return Err(format!("{LIB_ENV} is not set; run scripts/v4/build-rul-core.sh").into());
        };
        assert!(matches!(
            ProbeLib::open(std::path::Path::new(&path)),
            Err(BridgeError::Symbol { .. })
        ));
        Ok(())
    }

    #[test]
    fn probe_path_is_derived_beside_the_core() {
        if std::env::var_os(PROBE_ENV).is_some() {
            return;
        }
        assert_eq!(
            probe_library_path(std::path::Path::new("/opt/rs/librustsale_core.so")),
            Some(PathBuf::from("/opt/rs/librustsale_probe.so"))
        );
        assert_eq!(
            probe_library_path(std::path::Path::new("/opt/rs/other.so")),
            None
        );
    }

    #[test]
    fn a_small_buffer_is_retried_once_with_the_largest() {
        let mut sizes = Vec::new();
        let answer = call_with_one_retry(|out| {
            sizes.push(out.len());
            if out.len() < CONV_OUT_MAX {
                return Ok(E_OUT_TOO_SMALL);
            }
            if let Some(head) = out.get_mut(..2) {
                head.copy_from_slice(b"{}");
            }
            Ok(2)
        });
        assert_eq!(answer.ok(), Some(b"{}".to_vec()));
        assert_eq!(sizes, [CONV_OUT_FIRST, CONV_OUT_MAX]);
    }

    #[test]
    fn a_second_out_too_small_is_an_error_not_a_loop() {
        let mut calls = 0;
        let answer = call_with_one_retry(|_| {
            calls += 1;
            Ok(E_OUT_TOO_SMALL)
        });
        assert_eq!(calls, 2);
        assert_eq!(
            answer.err().map(|e| e.code),
            Some("out_too_small".to_owned())
        );
    }

    #[test]
    fn application_codes_map_to_stable_error_codes() {
        assert_eq!(app_error(E_INVALID_REQUEST).code, "invalid_request");
        assert_eq!(app_error(E_UNSUPPORTED).code, "unsupported");
        assert_eq!(app_error(-105).code, "internal");
    }

    #[test]
    fn a_missing_library_is_unavailable_not_a_crash() {
        let error = open_checked(std::path::Path::new("/nonexistent/librustsale_core.so"));
        assert!(matches!(error, Err(RulError::Bridge(_))));
    }

    /// Needs the library from `scripts/v4/build-rul-core.sh` in `RUSTSALE_RUL_CORE_LIB`.
    #[test]
    fn the_real_core_answers_and_survives_traps() -> Result<(), Box<dyn std::error::Error>> {
        let Some(path) = std::env::var_os(LIB_ENV) else {
            return Err(format!("{LIB_ENV} is not set; run scripts/v4/build-rul-core.sh").into());
        };
        let lib = open_checked(std::path::Path::new(&path))?;
        let api = Api(&lib);
        assert_eq!(api.abi_version()?, ABI_VERSION);
        assert_eq!(api.ping(20)?, 41);
        let probe_lib = open_probes(lib.path()).map_err(|e| e.message)?;
        let probes = Probes(&probe_lib);
        assert_eq!(probes.assert_nan(), Err(RulError::Trap(70)));
        assert_eq!(probes.oob(b"abc", 99), Err(RulError::Trap(71)));
        assert_eq!(probes.div(7, 0), Err(RulError::Trap(72)));
        assert_eq!(probes.cast(f64::NAN), Err(RulError::Trap(73)));
        assert_eq!(probes.region(17), Err(RulError::Trap(74)));
        assert_eq!(probes.stack(0), Err(RulError::Trap(75)));
        assert_eq!(probes.indirect(1), Err(RulError::Trap(76)));
        assert_eq!(api.ping(1)?, 3);
        Ok(())
    }

    /// The channel filter of #141 through the host path, with the same answer the golden fixtures pin.
    #[test]
    fn the_real_core_answers_conversation_requests() -> Result<(), Box<dyn std::error::Error>> {
        let Some(path) = std::env::var_os(LIB_ENV) else {
            return Err(format!("{LIB_ENV} is not set; run scripts/v4/build-rul-core.sh").into());
        };
        let lib = open_checked(std::path::Path::new(&path))?;
        let api = Api(&lib);
        let request = serde_json::json!({
            "op": "channel_filter",
            "input": { "channels": ["zalo"], "items": [
                { "channel": "zalo", "id": 1 }, { "channel": "email", "id": 2 } ] }
        });
        let bytes = serde_json::to_vec(&request)?;
        let answer = call_with_one_retry(|out| api.conv_util(&bytes, out))?;
        let json: JsonValue = serde_json::from_slice(&answer)?;
        assert_eq!(json["ok"], true);
        assert_eq!(json["count"], 1);
        // An unknown op is -104, never a trap.
        let bad = serde_json::to_vec(&serde_json::json!({ "op": "nope", "input": {} }))?;
        let error = call_with_one_retry(|out| api.conv_util(&bad, out)).err();
        assert_eq!(error.map(|e| e.code), Some("unsupported".to_owned()));
        Ok(())
    }
}
