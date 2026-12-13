//! Command line: `rustsale-engine --data-dir <absolute path>` (or `RUSTSALE_DATA_DIR`).

use std::ffi::OsString;
use std::path::PathBuf;

/// Parsed arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Args {
    pub data_dir: PathBuf,
    pub secret_store: Option<String>,
    pub secrets_dir: Option<PathBuf>,
}

impl Args {
    /// Arguments formatted for [`rustsale_core::secret_store::SecretStoreConfig::resolve`].
    pub fn secret_store_argv(&self) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(backend) = &self.secret_store {
            out.push(String::from("--secret-store"));
            out.push(backend.clone());
        }
        if let Some(dir) = &self.secrets_dir {
            out.push(String::from("--secrets-dir"));
            out.push(dir.to_string_lossy().into_owned());
        }
        out
    }
}

/// Why the arguments are unusable (exit code 64).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UsageError {
    MissingDataDir,
    RelativeDataDir,
    UnknownArgument(String),
    MissingValue(&'static str),
}

impl std::fmt::Display for UsageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingDataDir => {
                f.write_str("missing --data-dir <absolute path> (or RUSTSALE_DATA_DIR)")
            }
            Self::RelativeDataDir => f.write_str("--data-dir must be an absolute path"),
            Self::UnknownArgument(a) => write!(f, "unknown argument: {a}"),
            Self::MissingValue(flag) => write!(f, "{flag} needs a value"),
        }
    }
}

/// Parses `args` (without the program name). `env_data_dir` is the value of `RUSTSALE_DATA_DIR`, used when
/// `--data-dir` is absent.
///
/// # Errors
/// See [`UsageError`].
pub fn parse<I>(args: I, env_data_dir: Option<OsString>) -> Result<Args, UsageError>
where
    I: IntoIterator<Item = OsString>,
{
    let mut data_dir: Option<PathBuf> = None;
    let mut secret_store: Option<String> = None;
    let mut secrets_dir: Option<PathBuf> = None;
    let mut iter = args.into_iter();
    while let Some(arg) = iter.next() {
        let text = arg.to_string_lossy().into_owned();
        if text == "--data-dir" {
            let value = iter.next().ok_or(UsageError::MissingValue("--data-dir"))?;
            data_dir = Some(PathBuf::from(value));
        } else if let Some(value) = text.strip_prefix("--data-dir=") {
            data_dir = Some(PathBuf::from(value));
        } else if text == "--secret-store" {
            let value = iter
                .next()
                .ok_or(UsageError::MissingValue("--secret-store"))?;
            let value = value.to_string_lossy().into_owned();
            if value.is_empty() || value.starts_with("--") {
                return Err(UsageError::MissingValue("--secret-store"));
            }
            secret_store = Some(value);
        } else if let Some(value) = text.strip_prefix("--secret-store=") {
            if value.is_empty() {
                return Err(UsageError::MissingValue("--secret-store"));
            }
            secret_store = Some(value.to_string());
        } else if text == "--secrets-dir" {
            let value = iter
                .next()
                .ok_or(UsageError::MissingValue("--secrets-dir"))?;
            if value.is_empty() || value.to_string_lossy().starts_with("--") {
                return Err(UsageError::MissingValue("--secrets-dir"));
            }
            secrets_dir = Some(PathBuf::from(value));
        } else if let Some(value) = text.strip_prefix("--secrets-dir=") {
            if value.is_empty() {
                return Err(UsageError::MissingValue("--secrets-dir"));
            }
            secrets_dir = Some(PathBuf::from(value));
        } else {
            return Err(UsageError::UnknownArgument(text));
        }
    }
    let data_dir = data_dir
        .or_else(|| env_data_dir.filter(|v| !v.is_empty()).map(PathBuf::from))
        .ok_or(UsageError::MissingDataDir)?;
    if !data_dir.is_absolute() {
        return Err(UsageError::RelativeDataDir);
    }
    Ok(Args {
        data_dir,
        secret_store,
        secrets_dir,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn os(items: &[&str]) -> Vec<OsString> {
        items.iter().map(OsString::from).collect()
    }

    #[test]
    fn flag_value_equals_form_and_env_fallback() {
        let a = parse(os(&["--data-dir", "/tmp/x"]), None).unwrap();
        assert_eq!(a.data_dir, PathBuf::from("/tmp/x"));
        let a = parse(os(&["--data-dir=/tmp/y"]), None).unwrap();
        assert_eq!(a.data_dir, PathBuf::from("/tmp/y"));
        let a = parse(os(&[]), Some(OsString::from("/tmp/z"))).unwrap();
        assert_eq!(a.data_dir, PathBuf::from("/tmp/z"));
        let a = parse(
            os(&["--data-dir", "/tmp/x"]),
            Some(OsString::from("/tmp/z")),
        )
        .unwrap();
        assert_eq!(a.data_dir, PathBuf::from("/tmp/x"));
    }

    #[test]
    fn rejects_missing_relative_and_unknown() {
        assert_eq!(parse(os(&[]), None), Err(UsageError::MissingDataDir));
        assert_eq!(
            parse(os(&[]), Some(OsString::new())),
            Err(UsageError::MissingDataDir)
        );
        assert_eq!(
            parse(os(&["--data-dir", "rel/dir"]), None),
            Err(UsageError::RelativeDataDir)
        );
        assert_eq!(
            parse(os(&["--data-dir"]), None),
            Err(UsageError::MissingValue("--data-dir"))
        );
        assert_eq!(
            parse(os(&["--nope"]), None),
            Err(UsageError::UnknownArgument(String::from("--nope")))
        );
        assert_eq!(
            parse(os(&["--data-dir", "/tmp/x", "--secret-store"]), None),
            Err(UsageError::MissingValue("--secret-store"))
        );
        assert_eq!(
            parse(os(&["--data-dir", "/tmp/x", "--secrets-dir="]), None),
            Err(UsageError::MissingValue("--secrets-dir"))
        );
    }

    #[test]
    fn parses_secret_store_flags() {
        let a = parse(
            os(&[
                "--data-dir",
                "/tmp/x",
                "--secret-store",
                "file",
                "--secrets-dir=/tmp/x/sec",
            ]),
            None,
        )
        .unwrap();
        assert_eq!(a.secret_store.as_deref(), Some("file"));
        assert_eq!(a.secrets_dir, Some(PathBuf::from("/tmp/x/sec")));
        assert_eq!(
            a.secret_store_argv(),
            vec!["--secret-store", "file", "--secrets-dir", "/tmp/x/sec"]
        );
    }
}
