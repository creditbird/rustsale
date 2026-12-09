//! `RulCore`: the NSH module over the Verified Rul core (`librustsale_core`).
//!
//! The C contract is `rul-core/abi/rustsale_core.h`; the dynamic loading and every `unsafe` block
//! live in the `abi_bridge` crate. This file is the one place that pairs a symbol name with its C
//! signature, turns the three failure classes (trap, ABI error, bridge error) into `CoreApiError`s
//! with stable codes, and keeps the loaded library behind a `Mutex` because the contract allows one
//! caller at a time per handle.

use crate::error::CoreApiError;
use abi_bridge::{AbiResult, BridgeError, Outcome, RulLib};
use nsh_core::JsonValue;
use nsh_core::prelude::*;
use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

/// `RUSTSALE_CORE_ABI_VERSION` in `rustsale_core.h`. A library with another version is refused.
pub(crate) const ABI_VERSION: i64 = 1;
/// The variable that names the library when `RulCore.load` gets no path.
const LIB_ENV: &str = "RUSTSALE_RUL_CORE_LIB";
/// Largest integer a JS number holds exactly (2^53 - 1).
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;

static CORE: Mutex<Option<RulLib>> = Mutex::new(None);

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
pub(crate) struct Api<'a>(pub(crate) &'a RulLib);

impl Api<'_> {
    pub(crate) fn abi_version(&self) -> Result<i64, RulError> {
        value(self.0.call0("rustsale_core_abi_version")?)
    }

    pub(crate) fn ping(&self, token: i64) -> Result<i64, RulError> {
        value(self.0.call_i64("rustsale_core_ping", token)?)
    }

    /// Copies `min(input, out)` bytes into `out` and returns the count.
    pub(crate) fn buf_echo(&self, input: &[u8], out: &mut [u8]) -> Result<i64, RulError> {
        value(self.0.call_buf_buf("rustsale_core_buf_echo", input, out)?)
    }

    pub(crate) fn probe_div(&self, a: i64, b: i64) -> Result<i64, RulError> {
        value(self.0.call_i64_i64("rustsale_probe_trap_div", a, b)?)
    }

    pub(crate) fn probe_oob(&self, input: &[u8], idx: i64) -> Result<i64, RulError> {
        value(self.0.call_buf_i64("rustsale_probe_trap_oob", input, idx)?)
    }

    pub(crate) fn probe_cast(&self, x: f64) -> Result<i64, RulError> {
        value(self.0.call_f64("rustsale_probe_trap_cast", x)?)
    }

    pub(crate) fn probe_assert(&self, x: f64) -> Result<i64, RulError> {
        // `ret=f64`: the status is what matters; the value is read through `outcome` only on success.
        value(self.0.call_f64("rustsale_probe_trap_assert", x)?)
    }
}

/// Opens `path` and refuses a library with another ABI version.
pub(crate) fn open_checked(path: &std::path::Path) -> Result<RulLib, RulError> {
    let lib = RulLib::open(path)?;
    let found = Api(&lib).abi_version()?;
    if found != ABI_VERSION {
        return Err(RulError::Version { found });
    }
    Ok(lib)
}

/// Runs `f` on the loaded library, or fails with `unavailable` when `RulCore.load` was not called.
fn with_lib<T>(f: impl FnOnce(&Api<'_>) -> Result<T, RulError>) -> Result<T, CoreApiError> {
    let guard = CORE.lock().unwrap_or_else(PoisonError::into_inner);
    let lib = guard.as_ref().ok_or_else(|| {
        CoreApiError::new(
            "unavailable",
            "the Rul core is not loaded: call RulCore.load() first",
        )
    })?;
    Ok(f(&Api(lib))?)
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

fn library_path(path: Option<String>) -> Result<PathBuf, CoreApiError> {
    let explicit = path.filter(|p| !p.trim().is_empty());
    let chosen = explicit.or_else(|| std::env::var(LIB_ENV).ok().filter(|p| !p.trim().is_empty()));
    chosen.map(PathBuf::from).ok_or_else(|| {
        CoreApiError::invalid(format!(
            "no library path: pass one to RulCore.load or set {LIB_ENV} (build it with scripts/v4/build-rul-core.sh)"
        ))
    })
}

/// Loads the library and checks its ABI version; the answer is `{ path, abiVersion }`.
fn load(path: Option<String>) -> Result<JsonValue, CoreApiError> {
    let path = library_path(path)?;
    let lib = open_checked(&path).map_err(CoreApiError::from)?;
    let shown = path.display().to_string();
    *CORE.lock().unwrap_or_else(PoisonError::into_inner) = Some(lib);
    Ok(serde_json::json!({ "path": shown, "abiVersion": ABI_VERSION }))
}

/// The host-survives-a-trap proof: every probe must come back as a trap status, and the library
/// must still answer afterwards.
fn self_test() -> Result<JsonValue, CoreApiError> {
    with_lib(|api| {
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
        record("div0", api.probe_div(7, 0));
        record("oob", api.probe_oob(b"abc", 99));
        record("cast_nan", api.probe_cast(f64::NAN));
        record("assert_nan", api.probe_assert(f64::NAN));
        let alive = api.ping(1)?;
        Ok(serde_json::json!({
            "abiVersion": api.abi_version()?,
            "ping": ping,
            "echoedBytes": echoed,
            "traps": traps,
            "aliveAfterTraps": alive == 3,
        }))
    })
}

/// The Verified Rul v1.2 core (`librustsale_core`), reached through the C-ABI bridge.
#[module]
pub struct RulCore;

#[module]
impl RulCore {
    /// Loads `librustsale_core` from `path` (default: the `RUSTSALE_RUL_CORE_LIB` variable), checks
    /// its ABI version and resolves `{ path, abiVersion }`. Rejects with `invalid_request` when no
    /// path is known and with `unavailable` when the library cannot be opened or has another version.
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

    /// Runs the host-survives-a-trap check: calls four deliberately trapping Rul exports and resolves
    /// `{ abiVersion, ping, echoedBytes, traps: [{ probe, status }], aliveAfterTraps }`. Every trap
    /// status is in 70..=76 and `aliveAfterTraps` is true when the library still answers afterwards.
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
        assert_eq!(api.ping(20)?, 41);
        assert_eq!(api.probe_div(7, 0), Err(RulError::Trap(72)));
        assert_eq!(api.probe_oob(b"abc", 99), Err(RulError::Trap(71)));
        assert_eq!(api.probe_cast(f64::NAN), Err(RulError::Trap(73)));
        assert_eq!(api.probe_assert(f64::NAN), Err(RulError::Trap(70)));
        assert_eq!(api.ping(1)?, 3);
        Ok(())
    }
}
