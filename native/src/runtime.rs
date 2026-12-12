//! The running core: one tokio runtime and one [`Core`] per process, started
//! by `Core.start` and reached by every export through the helpers below.

use crate::error::CoreApiError;
use crate::ports::{Bridge, nsh_ports};
use nsh_core::JsonValue;
use nsh_core::element::JsError;
use rustsale_core::host::{AppHandle, HostError};
use rustsale_core::{Core, CoreConfig};
use serde::Serialize;
use std::future::Future;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};

/// Folder name of the v4 data under the user's data dir. Isolated from every earlier version.
pub(crate) const DEV_DATA_FOLDER: &str = "rustsale-v4";
/// Folder names that start with this belong to earlier versions: the live v2 app
/// (`com.rustsale.crm`), the running v3 (`com.rustsale.crm.v3`, `com.rustsale.crm.v3-dev`) and any sibling.
/// v4 never opens them, except the one name in [`V4_APP_FOLDER`].
const LEGACY_DATA_PREFIX: &str = "com.rustsale.crm";
/// The NSH app id of v4 (`app/nsh.json`). Under `nsh run`/`nsh dev` the `dataDir` key does not apply and NSH
/// puts `process.dataDir` in `~/.local/share/<id>`, so this one name under the legacy prefix must pass (#235).
/// The match is exact (any letter case): a longer name such as `com.rustsale.crm.v4evil` or `com.rustsale.crm.v4.x`
/// is still refused, because the check fails closed on every name it does not know.
const V4_APP_FOLDER: &str = "com.rustsale.crm.v4";
/// Port of the v4 development local API (v2 uses 8787, v3-dev 8797).
pub(crate) const DEV_LOCAL_API_PORT: u16 = 8807;
/// The variable that would turn the Zalo webhook on.
const WEBHOOK_ENV: &str = "RUSTSALE_ZALO_WEBHOOK_URL";

/// A started core with the runtime that drives it.
pub(crate) struct Running {
    runtime: tokio::runtime::Runtime,
    core: Core,
    data_dir: PathBuf,
}

impl Running {
    pub(crate) fn data_dir(&self) -> &Path {
        &self.data_dir
    }
}

static RUNNING: Mutex<Option<Arc<Running>>> = Mutex::new(None);

pub(crate) fn running() -> Result<Arc<Running>, CoreApiError> {
    RUNNING
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .ok_or_else(CoreApiError::not_started)
}

/// The default data folder: `rustsale-v4`, beside (never inside) the v2 and v3 folders.
pub(crate) fn default_data_dir() -> Result<PathBuf, CoreApiError> {
    dirs_data_dir()
        .map(|base| base.join(DEV_DATA_FOLDER))
        .ok_or_else(|| CoreApiError::new("unavailable", "this system has no user data folder"))
}

fn dirs_data_dir() -> Option<PathBuf> {
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(xdg));
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    let home = PathBuf::from(home);
    if cfg!(target_os = "macos") {
        Some(home.join("Library").join("Application Support"))
    } else if cfg!(target_os = "windows") {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .or_else(|| Some(home.join("AppData").join("Roaming")))
    } else {
        Some(home.join(".local").join("share"))
    }
}

/// Whether a path component names the folder of v2 or v3: it starts with the legacy prefix (any letter case)
/// and is not exactly the v4 app folder.
fn is_legacy_folder(component: Component<'_>) -> bool {
    let Component::Normal(name) = component else {
        return false;
    };
    let name = name.to_string_lossy().to_lowercase();
    name.starts_with(LEGACY_DATA_PREFIX) && name != V4_APP_FOLDER
}

/// Refuses every earlier version's folder (`com.rustsale.crm*`: live v2, v3, running v3-dev), whatever
/// way the path is spelled: any path component that starts with the prefix, in any letter case. The v4 app
/// folder (`com.rustsale.crm.v4`, where NSH puts `process.dataDir` in `nsh run`/`nsh dev`) is the only exception.
pub(crate) fn check_data_dir(dir: &Path) -> Result<(), CoreApiError> {
    if dir.components().any(is_legacy_folder) {
        return Err(CoreApiError::invalid(
            "v4 must not use the data folder of v2 or v3 (com.rustsale.crm*): use rustsale-v4",
        ));
    }
    if dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(CoreApiError::invalid(
            "the data folder must not contain `..`",
        ));
    }
    Ok(())
}

/// The Zalo webhook stays off in v3 development: a set URL stops the start.
pub(crate) fn check_webhook_off(value: Option<&str>) -> Result<(), CoreApiError> {
    match value.map(str::trim) {
        Some(url) if !url.is_empty() => Err(CoreApiError::invalid(format!(
            "{WEBHOOK_ENV} is set; the Zalo webhook must stay disabled in v3 development"
        ))),
        _ => Ok(()),
    }
}

/// Starts the runtime and the core once. A second call returns the first.
pub(crate) fn boot(
    bridge: &Bridge,
    data_dir: PathBuf,
    local_api_port: u16,
) -> Result<Arc<Running>, CoreApiError> {
    let mut slot = RUNNING.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(existing) = slot.as_ref() {
        return Ok(existing.clone());
    }
    check_data_dir(&data_dir)?;
    check_webhook_off(std::env::var(WEBHOOK_ENV).ok().as_deref())?;
    rustsale_core::install_rustls_crypto_provider();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .thread_name("rustsale-core")
        .enable_all()
        .build()
        .map_err(|e| CoreApiError::internal(format!("cannot start the runtime: {e}")))?;
    let core = Core::start(
        CoreConfig {
            data_dir: data_dir.clone(),
            local_api_port: Some(local_api_port),
        },
        nsh_ports(bridge),
        runtime.handle(),
    )
    .map_err(|e| CoreApiError::new("unavailable", e.to_string()))?;
    let running = Arc::new(Running {
        runtime,
        core,
        data_dir,
    });
    *slot = Some(running.clone());
    Ok(running)
}

fn host(error: HostError) -> CoreApiError {
    CoreApiError::internal(error.to_string())
}

fn to_json<T: Serialize>(value: T) -> Result<JsonValue, CoreApiError> {
    serde_json::to_value(value)
        .map_err(|e| CoreApiError::internal(format!("cannot encode the answer: {e}")))
}

/// Runs a synchronous core command on a blocking thread, off the engine
/// thread, and gives its answer as JSON.
pub(crate) async fn on_blocking<T, E>(
    f: impl FnOnce(AppHandle) -> Result<T, E> + Send + 'static,
) -> Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
    E: Into<CoreApiError> + Send + 'static,
{
    let handle = running()?.core.handle().clone();
    let joined =
        nsh_core::prelude::blocking(move || f(handle).map_err(Into::into).and_then(to_json)).await;
    joined
        .map_err(|e| CoreApiError::internal(format!("background task failed: {e}")))?
        .map_err(JsError::from)
}

/// Runs an async core command on the core's own runtime and returns its typed
/// result.
pub(crate) async fn on_core_value<T, E, F>(
    f: impl FnOnce(AppHandle) -> F + Send + 'static,
) -> Result<T, CoreApiError>
where
    T: Send + 'static,
    E: Into<CoreApiError> + Send + 'static,
    F: Future<Output = Result<T, E>> + Send + 'static,
{
    let running = running()?;
    let handle = running.core.handle().clone();
    let task = running
        .runtime
        .spawn(async move { f(handle).await.map_err(Into::into) });
    task.await
        .map_err(|e| CoreApiError::internal(format!("core task failed: {e}")))?
}

/// Runs an async core command on the core's own runtime and gives its answer
/// as JSON.
pub(crate) async fn on_core<T, E, F>(
    f: impl FnOnce(AppHandle) -> F + Send + 'static,
) -> Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
    E: Into<CoreApiError> + Send + 'static,
    F: Future<Output = Result<T, E>> + Send + 'static,
{
    let value = on_core_value(f).await?;
    to_json(value).map_err(JsError::from)
}

/// An optional JSON argument as `T`; absent or `null` is `T::default()`.
pub(crate) fn args<T: serde::de::DeserializeOwned + Default>(
    value: Option<JsonValue>,
) -> Result<T, CoreApiError> {
    match value {
        None | Some(JsonValue::Null) => Ok(T::default()),
        Some(value) => body(value),
    }
}

/// A required JSON argument as `T`.
pub(crate) fn body<T: serde::de::DeserializeOwned>(value: JsonValue) -> Result<T, CoreApiError> {
    serde_path_to_error::deserialize(value).map_err(|error| body_error(&error))
}

/// What an id field of the wrong type (a string, a bool, null, a fraction) says.
const ID_WRONG_TYPE: &str = "id has the wrong type: it must be a whole number";

/// A clean message for a body that did not deserialize. serde's own wording ("invalid type:
/// floating point `1.5`, expected i64") is jargon for the person using the app, so a type fault
/// in an id field says the id has the wrong type, a whole number that does not fit says "id is
/// out of range", a fault in another field names that field, and a missing field keeps serde's
/// plain "missing field `x`".
fn body_error(error: &serde_path_to_error::Error<serde_json::Error>) -> CoreApiError {
    let detail = error.inner().to_string();
    if detail.starts_with("missing field") || detail.starts_with("unknown field") {
        let detail = detail.split(" at line ").next().unwrap_or(&detail);
        return CoreApiError::invalid(format!("invalid argument: {detail}"));
    }
    let type_fault = detail.starts_with("invalid type")
        || detail.starts_with("invalid value")
        || detail.contains("out of range");
    let field = error.path().iter().rev().find_map(|segment| match segment {
        serde_path_to_error::Segment::Map { key } => Some(key.as_str()),
        _ => None,
    });
    match (type_fault, field) {
        (true, Some(field)) if is_id_field(field) => {
            if detail.starts_with("invalid type") {
                CoreApiError::invalid(ID_WRONG_TYPE)
            } else {
                CoreApiError::invalid("id is out of range")
            }
        }
        (true, Some(field)) => CoreApiError::invalid(format!(
            "invalid argument: `{field}` has the wrong type or is out of range"
        )),
        (true, None) => CoreApiError::invalid("invalid argument: wrong type or out of range"),
        (false, _) => CoreApiError::invalid("invalid argument: the request is malformed"),
    }
}

/// Whether a field name holds a row id: `id`, `ids`, `lead_id`, `leadId`, `channel_account_ids`...
fn is_id_field(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "id"
        || lower == "ids"
        || lower.ends_with("_id")
        || lower.ends_with("_ids")
        || (name.ends_with("Id") || name.ends_with("Ids"))
}

/// A page size from JS: absent is 0 (the core then picks its default).
pub(crate) fn limit(value: Option<f64>) -> u32 {
    match value {
        Some(n) if n.is_finite() && n > 0.0 => n.min(f64::from(u32::MAX)) as u32,
        _ => 0,
    }
}

/// A positional row id as the caller passed it: a JS number (`f64`) or any JS value
/// (`JsonValue`). Binding an id parameter as `JsonValue` lets this crate answer a string, bool,
/// null, array or object with `invalid_request` and "wrong type", where the binding layer would
/// throw its own `TypeError` that carries no `code`.
pub(crate) trait IdArg {
    /// The id as a number; any value that is not a number is a wrong type.
    fn to_number(&self) -> Result<f64, CoreApiError>;
    /// Whether an optional id was left out (`null` counts as left out).
    fn is_absent(&self) -> bool;
}

impl IdArg for f64 {
    fn to_number(&self) -> Result<f64, CoreApiError> {
        Ok(*self)
    }

    fn is_absent(&self) -> bool {
        false
    }
}

impl IdArg for JsonValue {
    fn to_number(&self) -> Result<f64, CoreApiError> {
        self.as_f64()
            .ok_or_else(|| CoreApiError::invalid(ID_WRONG_TYPE))
    }

    fn is_absent(&self) -> bool {
        self.is_null()
    }
}

/// A positional id as a whole number. NaN, infinities and fractions are not whole numbers, so
/// they are a wrong type like a string is; a whole number that does not fit is a range fault.
fn whole_id(value: &impl IdArg) -> Result<f64, CoreApiError> {
    let number = value.to_number()?;
    if number.is_finite() && number.fract() == 0.0 {
        Ok(number)
    } else {
        Err(CoreApiError::invalid(ID_WRONG_TYPE))
    }
}

/// A JS value as an `i32` row id. Row ids are whole and not negative, so NaN, infinities,
/// fractions, negatives, non-numbers and values an `i32` cannot hold are refused instead of being
/// truncated or wrapped onto another row.
pub(crate) fn id32(value: impl IdArg) -> Result<i32, CoreApiError> {
    let number = whole_id(&value)?;
    if number >= 0.0 && number <= f64::from(i32::MAX) {
        Ok(number as i32)
    } else {
        Err(CoreApiError::invalid("id is out of range"))
    }
}

/// The largest whole number a JS number holds exactly (2^53).
const MAX_SAFE_ID: f64 = 9_007_199_254_740_992.0;

/// A JS value as an `i64` row id. Row ids are whole, not negative and no larger than a JS number
/// holds exactly, so NaN, infinities, fractions, negatives, non-numbers and values past 2^53 are
/// refused instead of being truncated or rounded onto another row.
pub(crate) fn id64(value: impl IdArg) -> Result<i64, CoreApiError> {
    let number = whole_id(&value)?;
    if (0.0..=MAX_SAFE_ID).contains(&number) {
        Ok(number as i64)
    } else {
        Err(CoreApiError::invalid("id is out of range"))
    }
}

/// An absent (or `null`) id as `None`, or a present one as a checked `i32` row id.
pub(crate) fn optional_id32<T: IdArg>(value: Option<T>) -> Result<Option<i32>, CoreApiError> {
    value.filter(|v| !v.is_absent()).map(id32).transpose()
}

/// An absent (or `null`) id as `None`, or a present one as a checked `i64` row id.
pub(crate) fn optional_id64<T: IdArg>(value: Option<T>) -> Result<Option<i64>, CoreApiError> {
    value.filter(|v| !v.is_absent()).map(id64).transpose()
}

/// A list of ids as checked `i32` row ids; a list that is not a list of numbers is a wrong type.
pub(crate) fn id32_list<T: IdArg>(values: Vec<T>) -> Result<Vec<i32>, CoreApiError> {
    values.into_iter().map(id32).collect()
}

/// A row id that reached a struct through `body`/`args` as an `i32`: it is whole by its type, so
/// only the sign is left to check. 0 keeps the meaning the raw guards give it.
pub(crate) fn checked_id32(value: i32) -> Result<i32, CoreApiError> {
    id32(f64::from(value))
}

/// A row id that reached a struct through `body`/`args` as an `i64`: it must not be negative and
/// must still be a number JS can hold exactly.
pub(crate) fn checked_id64(value: i64) -> Result<i64, CoreApiError> {
    if (value as f64) as i64 != value {
        return Err(CoreApiError::invalid("id is out of range"));
    }
    id64(value as f64)?;
    Ok(value)
}

/// An absent `Option<i32>` row id that reached a struct through `body`/`args`.
pub(crate) fn checked_optional_id32(value: Option<i32>) -> Result<Option<i32>, CoreApiError> {
    value.map(checked_id32).transpose()
}

/// An absent `Option<i64>` row id that reached a struct through `body`/`args`.
pub(crate) fn checked_optional_id64(value: Option<i64>) -> Result<Option<i64>, CoreApiError> {
    value.map(checked_id64).transpose()
}

/// A list of `i32` row ids that reached a struct through `body`/`args`.
pub(crate) fn checked_ids32(values: Vec<i32>) -> Result<Vec<i32>, CoreApiError> {
    values.into_iter().map(checked_id32).collect()
}

/// A list of `i64` row ids that reached a struct through `body`/`args`.
pub(crate) fn checked_ids64(values: Vec<i64>) -> Result<Vec<i64>, CoreApiError> {
    values.into_iter().map(checked_id64).collect()
}

/// The state of type `S` of the running core.
pub(crate) fn state_of<S: Send + Sync + 'static>(
    handle: &AppHandle,
) -> Result<rustsale_core::host::State<'_, S>, CoreApiError> {
    handle.state::<S>().map_err(host)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    #[allow(dead_code)]
    struct Probe {
        lead_id: i64,
        other: Option<Vec<Inner>>,
        name: String,
        port: Option<u16>,
    }

    #[derive(Debug, serde::Deserialize)]
    #[allow(dead_code)]
    struct Inner {
        id: u32,
    }

    fn message(value: JsonValue) -> (String, String) {
        match body::<Probe>(value) {
            Ok(_) => (String::new(), String::new()),
            Err(error) => (error.code, error.message),
        }
    }

    #[test]
    fn positional_ids_of_the_wrong_type_say_so() {
        // int8: a string, bool, null, object, array or fraction never reaches the core, and
        // reports a wrong type (not a null code, and not "out of range").
        for value in [
            serde_json::json!("7"),
            serde_json::json!(true),
            serde_json::json!(null),
            serde_json::json!({ "id": 1 }),
            serde_json::json!([1]),
            serde_json::json!(1.5),
        ] {
            for error in [id32(value.clone()).err(), id64(value.clone()).err()] {
                let error = error.unwrap_or_else(|| CoreApiError::invalid("accepted"));
                assert_eq!(error.code, "invalid_request", "{value}");
                assert_eq!(error.message, ID_WRONG_TYPE, "{value}");
            }
        }
        assert_eq!(
            id32(f64::NAN).err().map(|error| error.message),
            Some(ID_WRONG_TYPE.to_owned())
        );
    }

    #[test]
    fn positional_ids_out_of_range_and_valid_ids() {
        for value in [serde_json::json!(-1), serde_json::json!(4_294_967_297_u64)] {
            let error = id32(value.clone()).err();
            assert_eq!(
                error.map(|error| (error.code, error.message)),
                Some((
                    "invalid_request".to_owned(),
                    "id is out of range".to_owned()
                )),
                "{value}"
            );
        }
        assert_eq!(id32(serde_json::json!(7)).ok(), Some(7));
        assert_eq!(id32(7.0_f64).ok(), Some(7));
        assert_eq!(id64(serde_json::json!(9)).ok(), Some(9));
        assert_eq!(optional_id32::<JsonValue>(None).ok(), Some(None));
        assert_eq!(
            optional_id32(Some(serde_json::json!(null))).ok(),
            Some(None)
        );
        assert_eq!(
            optional_id32(Some(serde_json::json!("x")))
                .err()
                .map(|error| error.message),
            Some(ID_WRONG_TYPE.to_owned())
        );
        assert_eq!(
            id32_list(vec![serde_json::json!(1), serde_json::json!(2)]).ok(),
            Some(vec![1, 2])
        );
        assert!(id32_list(vec![serde_json::json!(1), serde_json::json!("2")]).is_err());
    }

    #[test]
    fn id_of_the_wrong_type_in_a_body_says_so() {
        // N5: a string, a bool, null or a fraction in an id field is a wrong type, not a range fault.
        for lead_id in [
            serde_json::json!(1.5),
            serde_json::json!(1e20),
            serde_json::json!("7"),
            serde_json::json!(null),
            serde_json::json!(true),
        ] {
            let (code, text) = message(serde_json::json!({ "leadId": lead_id, "name": "x" }));
            assert_eq!(code, "invalid_request");
            assert_eq!(
                text, "id has the wrong type: it must be a whole number",
                "{lead_id}"
            );
        }
        // Nested ids.
        let (code, text) =
            message(serde_json::json!({ "leadId": 1, "name": "x", "other": [{ "id": "a" }] }));
        assert_eq!(
            (code.as_str(), text.as_str()),
            (
                "invalid_request",
                "id has the wrong type: it must be a whole number"
            )
        );
        let (_, text) =
            message(serde_json::json!({ "leadId": 1, "name": "x", "other": [{ "id": 2.5 }] }));
        assert_eq!(text, "id has the wrong type: it must be a whole number");
    }

    #[test]
    fn id_out_of_range_in_a_body_says_so() {
        // A whole number the type cannot hold (a negative for an unsigned id) is a range fault.
        let (code, text) =
            message(serde_json::json!({ "leadId": 1, "name": "x", "other": [{ "id": -1 }] }));
        assert_eq!(
            (code.as_str(), text.as_str()),
            ("invalid_request", "id is out of range")
        );
        let (code, text) = message(serde_json::json!({ "leadId": 9.3e18, "name": "x" }));
        assert_eq!(code, "invalid_request");
        assert!(text.starts_with("id "), "{text}");
    }

    #[test]
    fn other_faults_keep_no_serde_wording() {
        let (code, text) = message(serde_json::json!({ "leadId": 1, "name": 5 }));
        assert_eq!(code, "invalid_request");
        assert_eq!(
            text,
            "invalid argument: `name` has the wrong type or is out of range"
        );
        let (_, text) = message(serde_json::json!({ "leadId": 1, "name": "x", "port": 70000 }));
        assert_eq!(
            text,
            "invalid argument: `port` has the wrong type or is out of range"
        );
        let (_, text) = message(serde_json::json!({ "leadId": 1 }));
        assert_eq!(text, "invalid argument: missing field `name`");
        for text in [
            message(serde_json::json!({ "leadId": 1.5, "name": "x" })).1,
            message(serde_json::json!({ "leadId": 1, "name": 5 })).1,
            message(serde_json::json!({ "leadId": 1, "name": "x", "port": 70000 })).1,
        ] {
            assert!(!text.contains("expected"), "{text}");
            assert!(!text.contains("floating point"), "{text}");
            assert!(!text.contains("invalid type"), "{text}");
        }
    }

    #[test]
    fn live_folder_is_refused_in_any_spelling() {
        for path in [
            "/home/u/.local/share/com.rustsale.crm",
            "/home/u/.local/share/com.rustsale.crm/",
            "/home/u/.local/share/com.rustsale.crm/rustsale.db",
            "com.rustsale.crm",
        ] {
            assert!(check_data_dir(Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn the_v3_folders_are_refused_in_any_spelling() {
        for path in [
            "/home/u/.local/share/com.rustsale.crm.v3-dev",
            "/home/u/.local/share/com.rustsale.crm.v3-dev/rustsale.db",
            "/home/u/.local/share/Com.RustSale.CRM.v3-dev",
            "/home/u/.local/share/com.rustsale.crm.v3",
        ] {
            assert!(check_data_dir(Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn the_v4_folder_is_allowed() {
        assert!(check_data_dir(Path::new("/home/u/.local/share/rustsale-v4")).is_ok());
        assert!(check_data_dir(Path::new("/tmp/rustsale-test")).is_ok());
    }

    #[test]
    fn parent_dir_components_are_refused() {
        assert!(check_data_dir(Path::new("/tmp/x/../com.rustsale.crm")).is_err());
        assert!(check_data_dir(Path::new("/tmp/x/../y")).is_err());
    }

    /// NSH keeps `Storage` (license session, locale, currency) and the webview data per app id, so a
    /// v4 build sharing the v3 id would read and overwrite the running v3's session. The id and the
    /// explicit `dataDir` must put v4 somewhere v3 never writes.
    #[test]
    fn nsh_storage_never_shares_the_v3_app_folder() -> Result<(), Box<dyn std::error::Error>> {
        let v3_ids = [
            "com.rustsale.crm",
            "com.rustsale.crm.v3",
            "com.rustsale.crm.v3-dev",
        ];
        let mut seen = Vec::new();
        for (file, text) in [
            ("native/nsh.json", include_str!("../nsh.json")),
            ("app/nsh.json", include_str!("../../app/nsh.json")),
        ] {
            let manifest: serde_json::Value = serde_json::from_str(text)?;
            let id = manifest["id"].as_str().ok_or("id is missing")?;
            let data_dir = manifest["dataDir"]
                .as_str()
                .ok_or("dataDir is missing: NSH would fall back to a folder named after the id")?;
            assert_eq!(id, "com.rustsale.crm.v4", "{file}");
            assert!(
                !v3_ids.iter().any(|v3| v3.eq_ignore_ascii_case(id)),
                "{file}: id {id} is a v2/v3 app id"
            );
            assert!(data_dir.contains("rustsale-v4"), "{file}: {data_dir}");
            assert!(
                !data_dir.to_ascii_lowercase().contains("com.rustsale.crm"),
                "{file}: dataDir points into a v2/v3 folder: {data_dir}"
            );
            // The default folder (used if `dataDir` were dropped) must not be a v3 one either.
            assert!(
                !v3_ids
                    .iter()
                    .any(|v3| id.starts_with(v3) && id.len() == v3.len()),
                "{file}"
            );
            seen.push((id.to_owned(), data_dir.to_owned()));
        }
        assert_eq!(seen.first(), seen.last(), "app and native must agree");
        Ok(())
    }

    /// #235: `nsh run`/`nsh dev` give `process.dataDir` = `~/.local/share/com.rustsale.crm.v4`, which the
    /// core must accept; the v2/v3 ids stay refused in any letter case, and so does every longer sibling name.
    #[test]
    fn the_v4_app_folder_passes_and_every_other_legacy_name_is_refused() {
        for path in [
            "/home/u/.local/share/com.rustsale.crm.v4",
            "/home/u/.local/share/com.rustsale.crm.v4/",
            "/home/u/.local/share/com.rustsale.crm.v4/rustsale.db",
            "/home/u/.local/share/COM.RustSale.CRM.V4",
            "com.rustsale.crm.v4",
        ] {
            assert!(check_data_dir(Path::new(path)).is_ok(), "{path}");
        }
        for path in [
            "/home/u/.local/share/COM.RUSTSALE.CRM",
            "/home/u/.local/share/Com.RustSale.Crm.V3",
            "/home/u/.local/share/COM.RUSTSALE.CRM.V3-DEV/x",
            "/home/u/.local/share/com.rustsale.crm.v3.desktop",
            // Not the exact v4 id: refused (fail closed), whatever follows `v4`.
            "/home/u/.local/share/com.rustsale.crm.v4evil",
            "/home/u/.local/share/com.rustsale.crm.v4.desktop",
            "/home/u/.local/share/com.rustsale.crm.v4-dev",
            "/home/u/.local/share/com.rustsale.crm.v3x",
            "/home/u/.local/share/com.rustsale.crm.v2bench",
            // A v4 folder does not launder a v3 folder below or above it.
            "/home/u/.local/share/com.rustsale.crm.v4/com.rustsale.crm.v3-dev",
            "/home/u/.local/share/com.rustsale.crm/com.rustsale.crm.v4",
            // `..` is still refused, even next to the v4 folder.
            "/home/u/.local/share/com.rustsale.crm.v4/../x",
        ] {
            assert!(check_data_dir(Path::new(path)).is_err(), "{path}");
        }
    }

    #[test]
    fn webhook_url_blocks_the_start() {
        assert!(check_webhook_off(None).is_ok());
        assert!(check_webhook_off(Some("   ")).is_ok());
        assert!(check_webhook_off(Some("https://hook.example/x")).is_err());
    }

    #[test]
    fn default_dir_is_the_v4_one() {
        if let Ok(dir) = default_data_dir() {
            assert!(dir.ends_with("rustsale-v4"));
            assert!(check_data_dir(&dir).is_ok());
        }
    }

    #[test]
    fn row_ids_must_fit_an_i32() {
        assert_eq!(
            id32(4_294_967_297.0).map_err(|error| error.code),
            Err("invalid_request".to_string())
        );
        assert!(id32(f64::NAN).is_err());
        assert!(id32(f64::INFINITY).is_err());
        assert_eq!(id32(0.0).ok(), Some(0));
        assert_eq!(id32(f64::from(i32::MAX)).ok(), Some(i32::MAX));
        assert!(id32(f64::from(i32::MAX) + 1.0).is_err());
        assert!(id32(-1.0).is_err());
        assert!(id32(f64::from(i32::MIN)).is_err());
        assert!(id32(1.5).is_err());
        assert!(id32(-0.5).is_err());
        assert!(id32(f64::NEG_INFINITY).is_err());
    }

    #[test]
    fn row_ids_must_be_whole_non_negative_and_exact_in_js() {
        assert_eq!(id64(0.0).ok(), Some(0));
        assert_eq!(id64(42.0).ok(), Some(42));
        assert_eq!(id64(MAX_SAFE_ID).ok(), Some(9_007_199_254_740_992));
        for bad in [
            -1.0,
            1.5,
            -0.5,
            f64::NAN,
            f64::INFINITY,
            f64::NEG_INFINITY,
            MAX_SAFE_ID + 2.0,
        ] {
            assert_eq!(
                id64(bad).map_err(|error| error.code),
                Err("invalid_request".to_string()),
                "{bad}"
            );
        }
    }

    #[test]
    fn optional_ids_keep_an_absent_value() {
        assert_eq!(optional_id32::<f64>(None).ok(), Some(None));
        assert_eq!(optional_id32(Some(5.0)).ok(), Some(Some(5)));
        assert!(optional_id32(Some(5.5)).is_err());
        assert_eq!(optional_id64::<f64>(None).ok(), Some(None));
        assert_eq!(optional_id64(Some(5.0)).ok(), Some(Some(5)));
        assert!(optional_id64(Some(5.5)).is_err());
    }

    #[test]
    fn ids_already_deserialized_are_checked_for_their_sign() {
        assert_eq!(checked_id32(0).ok(), Some(0));
        assert_eq!(checked_id32(42).ok(), Some(42));
        assert_eq!(checked_id32(i32::MAX).ok(), Some(i32::MAX));
        assert_eq!(
            checked_id32(-1).map_err(|error| error.code),
            Err("invalid_request".to_string())
        );
        assert_eq!(checked_id64(0).ok(), Some(0));
        assert_eq!(checked_id64(42).ok(), Some(42));
        assert_eq!(
            checked_id64(9_007_199_254_740_992).ok(),
            Some(9_007_199_254_740_992)
        );
        for bad in [-1_i64, 9_007_199_254_740_993] {
            assert_eq!(
                checked_id64(bad).map_err(|error| error.code),
                Err("invalid_request".to_string()),
                "{bad}"
            );
        }
        assert_eq!(checked_optional_id32(None).ok(), Some(None));
        assert_eq!(checked_optional_id32(Some(5)).ok(), Some(Some(5)));
        assert!(checked_optional_id32(Some(-5)).is_err());
        assert_eq!(checked_optional_id64(None).ok(), Some(None));
        assert_eq!(checked_optional_id64(Some(5)).ok(), Some(Some(5)));
        assert!(checked_optional_id64(Some(-5)).is_err());
        assert_eq!(checked_ids32(vec![1, 2]).ok(), Some(vec![1, 2]));
        assert!(checked_ids32(vec![1, -2]).is_err());
        assert_eq!(checked_ids64(vec![1, 2]).ok(), Some(vec![1, 2]));
        assert!(checked_ids64(vec![1, -2]).is_err());
    }
}
