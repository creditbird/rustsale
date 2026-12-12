//! One `SecretStore` interface for every secret the worker and the sidecars keep
//! (channel tokens, the Facebook vault master key, later the license session).
//!
//! RS-V4 #229, ARCHITECTURE.md §3b rule 3: the core must not need a GUI/OS
//! service. A container has no OS keyring, so the backend is a choice:
//!
//! | backend   | where the secret lives                              | writable |
//! |-----------|-----------------------------------------------------|----------|
//! | `keyring` | OS keyring (desktop default)                        | yes      |
//! | `env`     | environment variable `RUSTSALE_SECRET_<NAME>`       | no       |
//! | `file`    | `<secrets dir>/<name>.secret`, mode 0600            | yes      |
//!
//! Pick the backend with `--secret-store <keyring|env|file>` or
//! `RUSTSALE_SECRET_STORE` (flag wins, default `keyring`). The `file` backend
//! reads its directory from `--secrets-dir` / `RUSTSALE_SECRETS_DIR`, default
//! `<data dir>/secrets` (the data dir is `RUSTSALE_DATA_DIR`).
//!
//! Secret values never appear in `Debug` output, errors or logs.
use std::fmt;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, OnceLock};

use thiserror::Error;

/// Environment variable that selects the backend.
pub const ENV_SECRET_STORE: &str = "RUSTSALE_SECRET_STORE";
/// Environment variable that sets the directory of the `file` backend.
pub const ENV_SECRETS_DIR: &str = "RUSTSALE_SECRETS_DIR";
/// Environment variable that sets the data directory (SQLite, media, spool, logs, secrets).
pub const ENV_DATA_DIR: &str = "RUSTSALE_DATA_DIR";
/// Prefix of the variables the `env` backend reads: `RUSTSALE_SECRET_<NAME>`.
pub const ENV_SECRET_PREFIX: &str = "RUSTSALE_SECRET_";

/// Keyring service name. Scoped to the v3 dev identifier so a dev build never
/// reads or creates a production secret. Revert together with `tauri.conf.json`
/// at cutover.
pub const DEFAULT_KEYRING_SERVICE: &str = "rustsale-v3-dev";
/// Directory (under the user's local data dir) used when `RUSTSALE_DATA_DIR` is unset.
const DEFAULT_DATA_DIR_NAME: &str = "rustsale-v3-dev";

/// Hard cap for one secret, on read and on write. A bigger file is a mistake
/// (or an attack on memory), not a secret.
pub const MAX_SECRET_BYTES: usize = 64 * 1024;
const MAX_NAME_LEN: usize = 64;
/// `RUSTSALE_SECRET_STORE` would collide with a secret called `store`.
const RESERVED_NAMES: &[&str] = &["store"];
const FILE_SUFFIX: &str = ".secret";

#[derive(Debug, Error)]
pub enum SecretError {
    #[error("invalid secret name {0:?}: use 1-64 characters from a-z, 0-9 and _, starting with a letter or digit, and not a reserved name")]
    InvalidName(String),
    #[error("the {backend} secret store is read-only: set the secret outside the app")]
    ReadOnly { backend: &'static str },
    #[error("unknown secret store {0:?}: use keyring, env or file")]
    UnknownBackend(String),
    #[error("{0} needs a value")]
    MissingArgValue(&'static str),
    #[error("secret is larger than {MAX_SECRET_BYTES} bytes")]
    TooLarge,
    #[error("secret is not valid UTF-8")]
    NotUtf8,
    #[error("secret file {path} must be a regular file")]
    NotRegularFile { path: PathBuf },
    #[error("secret file {path} is readable by other users: run chmod 600 on it")]
    InsecurePermissions { path: PathBuf },
    #[error("cannot resolve a secrets directory: set {ENV_SECRETS_DIR} or {ENV_DATA_DIR}")]
    NoDataDir,
    #[error("the process secret store is already initialised")]
    AlreadyInitialised,
    #[error("secret store I/O failed during {op}: {source}")]
    Io {
        op: &'static str,
        #[source]
        source: io::Error,
    },
    #[error("OS keyring failed during {op}: {message}")]
    Keyring { op: &'static str, message: String },
}

impl SecretError {
    fn io(op: &'static str) -> impl FnOnce(io::Error) -> Self {
        move |source| Self::Io { op, source }
    }

    fn keyring(op: &'static str) -> impl FnOnce(keyring::Error) -> Self {
        move |e| Self::Keyring {
            op,
            message: e.to_string(),
        }
    }
}

/// A validated secret name: `[a-z0-9_]{1,64}`, so it is safe as a file name,
/// a keyring user and an environment variable suffix without escaping.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct SecretName(String);

impl SecretName {
    pub fn new(name: &str) -> Result<Self, SecretError> {
        let mut chars = name.chars();
        let first_ok = chars
            .next()
            .is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
        let rest_ok = chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
        if !first_ok || !rest_ok || name.len() > MAX_NAME_LEN || RESERVED_NAMES.contains(&name) {
            return Err(SecretError::InvalidName(name.to_string()));
        }
        Ok(Self(name.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for SecretName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// A secret value that refuses to print itself.
#[derive(Clone, PartialEq, Eq)]
pub struct SecretValue(String);

impl SecretValue {
    pub fn new(value: String) -> Self {
        Self(value)
    }

    /// The plain text. Keep the result short-lived and never log it.
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretValue(<redacted>)")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SecretBackend {
    Keyring,
    Env,
    File,
}

impl SecretBackend {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Keyring => "keyring",
            Self::Env => "env",
            Self::File => "file",
        }
    }
}

impl FromStr for SecretBackend {
    type Err = SecretError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "keyring" => Ok(Self::Keyring),
            "env" => Ok(Self::Env),
            "file" => Ok(Self::File),
            _ => Err(SecretError::UnknownBackend(s.to_string())),
        }
    }
}

/// Secret storage used by the worker and every sidecar.
///
/// Calls are blocking (keyring and file I/O); async callers use `spawn_blocking`.
pub trait SecretStore: Send + Sync + fmt::Debug {
    fn backend(&self) -> SecretBackend;

    /// `Ok(None)` when the secret does not exist.
    fn get(&self, name: &SecretName) -> Result<Option<SecretValue>, SecretError>;

    /// Creates or replaces a secret. Fails with [`SecretError::ReadOnly`] on the `env` backend.
    fn set(&self, name: &SecretName, value: &str) -> Result<(), SecretError>;

    /// Removes a secret. Removing a missing secret succeeds (idempotent).
    fn delete(&self, name: &SecretName) -> Result<(), SecretError>;
}

// ---------------------------------------------------------------- keyring

/// OS keyring backend (desktop default).
#[derive(Debug, Clone)]
pub struct KeyringSecretStore {
    service: String,
}

impl KeyringSecretStore {
    pub fn new(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
        }
    }

    fn entry(&self, name: &SecretName, op: &'static str) -> Result<keyring::Entry, SecretError> {
        keyring::Entry::new(&self.service, name.as_str()).map_err(SecretError::keyring(op))
    }
}

impl SecretStore for KeyringSecretStore {
    fn backend(&self) -> SecretBackend {
        SecretBackend::Keyring
    }

    fn get(&self, name: &SecretName) -> Result<Option<SecretValue>, SecretError> {
        match self.entry(name, "open")?.get_password() {
            Ok(value) => Ok(Some(SecretValue::new(value))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(SecretError::keyring("get")(e)),
        }
    }

    fn set(&self, name: &SecretName, value: &str) -> Result<(), SecretError> {
        check_size(value)?;
        self.entry(name, "open")?
            .set_password(value)
            .map_err(SecretError::keyring("set"))
    }

    fn delete(&self, name: &SecretName) -> Result<(), SecretError> {
        match self.entry(name, "open")?.delete_password() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(SecretError::keyring("delete")(e)),
        }
    }
}

// -------------------------------------------------------------------- env

type EnvLookup = Box<dyn Fn(&str) -> Option<std::ffi::OsString> + Send + Sync>;

/// Read-only backend: `RUSTSALE_SECRET_<NAME>` (name upper-cased).
/// An empty variable counts as not set, because container tooling often
/// defines empty placeholders.
pub struct EnvSecretStore {
    lookup: EnvLookup,
}

impl EnvSecretStore {
    pub fn from_process_env() -> Self {
        Self {
            lookup: Box::new(|key| std::env::var_os(key)),
        }
    }

    /// Reads variables through `lookup` instead of the process environment (tests).
    pub fn with_lookup(
        lookup: impl Fn(&str) -> Option<std::ffi::OsString> + Send + Sync + 'static,
    ) -> Self {
        Self {
            lookup: Box::new(lookup),
        }
    }

    /// The variable that holds `name`, for example `RUSTSALE_SECRET_FACEBOOK_VAULT_KEY`.
    pub fn var_name(name: &SecretName) -> String {
        format!("{ENV_SECRET_PREFIX}{}", name.as_str().to_ascii_uppercase())
    }
}

impl fmt::Debug for EnvSecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("EnvSecretStore")
    }
}

impl SecretStore for EnvSecretStore {
    fn backend(&self) -> SecretBackend {
        SecretBackend::Env
    }

    fn get(&self, name: &SecretName) -> Result<Option<SecretValue>, SecretError> {
        let Some(raw) = (self.lookup)(&Self::var_name(name)) else {
            return Ok(None);
        };
        let value = raw.into_string().map_err(|_| SecretError::NotUtf8)?;
        if value.is_empty() {
            return Ok(None);
        }
        check_size(&value)?;
        Ok(Some(SecretValue::new(value)))
    }

    fn set(&self, _name: &SecretName, _value: &str) -> Result<(), SecretError> {
        Err(SecretError::ReadOnly { backend: "env" })
    }

    fn delete(&self, _name: &SecretName) -> Result<(), SecretError> {
        Err(SecretError::ReadOnly { backend: "env" })
    }
}

// ------------------------------------------------------------------- file

/// File backend for a container volume: one `<name>.secret` file per secret,
/// mode 0600, in a directory created with mode 0700. Writes go through a
/// temporary file and `rename`, so a reader never sees half a secret.
///
/// On read the file must be a regular file (symlinks are refused) that no
/// other user can read. One trailing newline is dropped, so a file written
/// with `echo` works. On non-Unix platforms the mode checks are skipped.
#[derive(Debug, Clone)]
pub struct FileSecretStore {
    dir: PathBuf,
}

impl FileSecretStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn path(&self, name: &SecretName) -> PathBuf {
        self.dir.join(format!("{}{FILE_SUFFIX}", name.as_str()))
    }

    fn ensure_dir(&self) -> Result<(), SecretError> {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&self.dir)
            .map_err(SecretError::io("create secrets dir"))
    }
}

impl SecretStore for FileSecretStore {
    fn backend(&self) -> SecretBackend {
        SecretBackend::File
    }

    fn get(&self, name: &SecretName) -> Result<Option<SecretValue>, SecretError> {
        let path = self.path(name);
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // Never follow a symlink; never block on a FIFO.
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let mut file = match options.open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(SecretError::io("open secret file")(e)),
        };
        let meta = file
            .metadata()
            .map_err(SecretError::io("stat secret file"))?;
        if !meta.is_file() {
            return Err(SecretError::NotRegularFile { path });
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o077 != 0 {
                return Err(SecretError::InsecurePermissions { path });
            }
        }
        if meta.len() > MAX_SECRET_BYTES as u64 {
            return Err(SecretError::TooLarge);
        }
        let mut buf = Vec::new();
        Read::by_ref(&mut file)
            .take(MAX_SECRET_BYTES as u64 + 1)
            .read_to_end(&mut buf)
            .map_err(SecretError::io("read secret file"))?;
        if buf.len() > MAX_SECRET_BYTES {
            return Err(SecretError::TooLarge);
        }
        let mut value = String::from_utf8(buf).map_err(|_| SecretError::NotUtf8)?;
        if value.ends_with('\n') {
            value.pop();
            if value.ends_with('\r') {
                value.pop();
            }
        }
        Ok(Some(SecretValue::new(value)))
    }

    fn set(&self, name: &SecretName, value: &str) -> Result<(), SecretError> {
        check_size(value)?;
        self.ensure_dir()?;
        let final_path = self.path(name);
        let tmp_path = self.dir.join(format!(
            ".{}.{:016x}.tmp",
            name.as_str(),
            rand::random::<u64>()
        ));

        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut file = options
            .open(&tmp_path)
            .map_err(SecretError::io("create temp secret file"))?;

        let written = file
            .write_all(value.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(SecretError::io("write secret file"))
            .and_then(|()| {
                std::fs::rename(&tmp_path, &final_path)
                    .map_err(SecretError::io("replace secret file"))
            });
        if written.is_err() {
            // Best effort: do not leave a half-written secret behind.
            let _ = std::fs::remove_file(&tmp_path);
        }
        written
    }

    fn delete(&self, name: &SecretName) -> Result<(), SecretError> {
        match std::fs::remove_file(self.path(name)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(SecretError::io("delete secret file")(e)),
        }
    }
}

fn check_size(value: &str) -> Result<(), SecretError> {
    if value.len() > MAX_SECRET_BYTES {
        return Err(SecretError::TooLarge);
    }
    Ok(())
}

// ----------------------------------------------------------------- config

/// Which backend to use and where, resolved from flags, environment and defaults.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SecretStoreConfig {
    pub backend: SecretBackend,
    /// Only the `file` backend needs it; `None` when no flag, variable or data dir gave one.
    pub secrets_dir: Option<PathBuf>,
    pub keyring_service: String,
}

impl SecretStoreConfig {
    /// Precedence for each setting: command-line flag, then environment, then default
    /// (`keyring`; `<data_dir>/secrets` when a data dir is known). Flags: `--secret-store`, `--secrets-dir`, each
    /// as `--flag value` or `--flag=value`. Other arguments are ignored. An empty
    /// environment value counts as not set.
    pub fn resolve(
        args: &[String],
        env: &dyn Fn(&str) -> Option<String>,
        data_dir: Option<&Path>,
    ) -> Result<Self, SecretError> {
        let non_empty_env = |key: &str| env(key).filter(|v| !v.trim().is_empty());

        let backend = match flag_value(args, "--secret-store")? {
            Some(v) => v.parse()?,
            None => match non_empty_env(ENV_SECRET_STORE) {
                Some(v) => v.parse()?,
                None => SecretBackend::Keyring,
            },
        };
        let secrets_dir = match flag_value(args, "--secrets-dir")? {
            Some(v) => Some(PathBuf::from(v)),
            None => non_empty_env(ENV_SECRETS_DIR)
                .map(PathBuf::from)
                .or_else(|| data_dir.map(|dir| dir.join("secrets"))),
        };
        Ok(Self {
            backend,
            secrets_dir,
            keyring_service: DEFAULT_KEYRING_SERVICE.to_string(),
        })
    }

    pub fn build(&self) -> Result<Box<dyn SecretStore>, SecretError> {
        Ok(match self.backend {
            SecretBackend::Keyring => {
                Box::new(KeyringSecretStore::new(self.keyring_service.clone()))
            }
            SecretBackend::Env => Box::new(EnvSecretStore::from_process_env()),
            SecretBackend::File => {
                let dir = self.secrets_dir.clone().ok_or(SecretError::NoDataDir)?;
                Box::new(FileSecretStore::new(dir))
            }
        })
    }
}

/// Value of `--flag value` or `--flag=value`; the first occurrence wins.
fn flag_value(args: &[String], flag: &'static str) -> Result<Option<String>, SecretError> {
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == flag {
            return match iter.next() {
                Some(v) if !v.starts_with("--") => Ok(Some(v.clone())),
                _ => Err(SecretError::MissingArgValue(flag)),
            };
        }
        if let Some(v) = arg
            .strip_prefix(flag)
            .and_then(|rest| rest.strip_prefix('='))
        {
            if v.is_empty() {
                return Err(SecretError::MissingArgValue(flag));
            }
            return Ok(Some(v.to_string()));
        }
    }
    Ok(None)
}

/// The data directory: `RUSTSALE_DATA_DIR` when set, otherwise the per-user
/// local data directory (`~/.local/share/rustsale-v3-dev` on Linux).
pub fn default_data_dir() -> Result<PathBuf, SecretError> {
    match std::env::var_os(ENV_DATA_DIR) {
        Some(dir) if !dir.is_empty() => Ok(PathBuf::from(dir)),
        _ => dirs::data_local_dir()
            .map(|base| base.join(DEFAULT_DATA_DIR_NAME))
            .ok_or(SecretError::NoDataDir),
    }
}

// ---------------------------------------------------------- process store

static PROCESS_STORE: OnceLock<Arc<dyn SecretStore>> = OnceLock::new();

/// Sets the store every caller in this process shares. Call once at startup,
/// after reading `--secret-store`; fails when a store is already in place
/// (including one created lazily by [`process_store`]).
pub fn init_process_store(store: Arc<dyn SecretStore>) -> Result<(), SecretError> {
    PROCESS_STORE
        .set(store)
        .map_err(|_| SecretError::AlreadyInitialised)
}

/// The shared store. When nobody called [`init_process_store`], it is built from
/// the environment only (`RUSTSALE_SECRET_STORE`, `RUSTSALE_SECRETS_DIR`,
/// `RUSTSALE_DATA_DIR`), with the keyring as the default.
pub fn process_store() -> Result<Arc<dyn SecretStore>, SecretError> {
    if let Some(store) = PROCESS_STORE.get() {
        return Ok(Arc::clone(store));
    }
    let env = |key: &str| std::env::var(key).ok();
    let data_dir = default_data_dir().ok();
    let config = SecretStoreConfig::resolve(&[], &env, data_dir.as_deref())?;
    let store: Arc<dyn SecretStore> = Arc::from(config.build()?);
    Ok(Arc::clone(PROCESS_STORE.get_or_init(|| store)))
}

#[cfg(test)]
#[path = "secret_store_test.rs"]
mod tests;
