use std::collections::HashMap;
use std::ffi::OsString;
use std::path::Path;

use super::*;

fn name(s: &str) -> SecretName {
    SecretName::new(s).unwrap()
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| s.to_string()).collect()
}

fn env_of(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
    let map: HashMap<String, String> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect();
    move |key| map.get(key).cloned()
}

fn env_store(pairs: &[(&str, &str)]) -> EnvSecretStore {
    let map: HashMap<String, OsString> = pairs
        .iter()
        .map(|(k, v)| (k.to_string(), OsString::from(v)))
        .collect();
    EnvSecretStore::with_lookup(move |key| map.get(key).cloned())
}

// ----------------------------------------------------------------- names

#[test]
fn name_accepts_lowercase_digits_and_underscore() {
    for ok in ["facebook_vault_key", "a", "0token", "k_9"] {
        assert!(SecretName::new(ok).is_ok(), "{ok}");
    }
    assert!(SecretName::new(&"a".repeat(64)).is_ok());
}

#[test]
fn name_rejects_traversal_case_separators_and_reserved() {
    for bad in [
        "",
        "../etc/passwd",
        "a/b",
        "a.b",
        "a-b",
        "A",
        "Token",
        "_x",
        "a b",
        "a\0b",
        "tên",
        "store",
    ] {
        assert!(
            matches!(SecretName::new(bad), Err(SecretError::InvalidName(_))),
            "{bad:?}"
        );
    }
    assert!(SecretName::new(&"a".repeat(65)).is_err());
}

#[test]
fn secret_value_debug_is_redacted() {
    let value = SecretValue::new("hunter2-very-secret".to_string());
    assert!(!format!("{value:?}").contains("hunter2"));
    assert_eq!(value.expose(), "hunter2-very-secret");
}

// --------------------------------------------------------------- backend

#[test]
fn backend_parses_case_insensitively_and_rejects_unknown() {
    assert_eq!(
        "keyring".parse::<SecretBackend>().unwrap(),
        SecretBackend::Keyring
    );
    assert_eq!(
        " ENV ".parse::<SecretBackend>().unwrap(),
        SecretBackend::Env
    );
    assert_eq!(
        "File".parse::<SecretBackend>().unwrap(),
        SecretBackend::File
    );
    assert!(matches!(
        "vault".parse::<SecretBackend>(),
        Err(SecretError::UnknownBackend(_))
    ));
}

// ------------------------------------------------------------------ file

#[test]
fn file_store_roundtrips_replaces_and_deletes() {
    let tmp = tempfile::tempdir().unwrap();
    let store = FileSecretStore::new(tmp.path().join("secrets"));
    let key = name("fb_token");

    assert_eq!(store.get(&key).unwrap(), None);
    store.set(&key, "v1").unwrap();
    assert_eq!(store.get(&key).unwrap().unwrap().expose(), "v1");
    store.set(&key, "v2").unwrap();
    assert_eq!(store.get(&key).unwrap().unwrap().expose(), "v2");

    store.delete(&key).unwrap();
    assert_eq!(store.get(&key).unwrap(), None);
    store.delete(&key).unwrap(); // idempotent
}

#[test]
fn file_store_leaves_no_temp_files_and_keeps_secrets_separate() {
    let tmp = tempfile::tempdir().unwrap();
    let store = FileSecretStore::new(tmp.path());
    store.set(&name("a"), "1").unwrap();
    store.set(&name("b"), "2").unwrap();
    store.set(&name("a"), "3").unwrap();

    let mut files: Vec<String> = std::fs::read_dir(tmp.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    files.sort();
    assert_eq!(files, ["a.secret", "b.secret"]);
    assert_eq!(store.get(&name("b")).unwrap().unwrap().expose(), "2");
}

#[cfg(unix)]
#[test]
fn file_store_creates_private_file_and_dir() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("nested").join("secrets");
    let store = FileSecretStore::new(&dir);
    store.set(&name("k"), "v").unwrap();

    let file_mode = std::fs::metadata(dir.join("k.secret"))
        .unwrap()
        .permissions()
        .mode();
    let dir_mode = std::fs::metadata(&dir).unwrap().permissions().mode();
    assert_eq!(file_mode & 0o777, 0o600);
    assert_eq!(
        dir_mode & 0o077,
        0,
        "secrets dir must not be group/other accessible"
    );
}

#[cfg(unix)]
#[test]
fn file_store_refuses_a_file_other_users_can_read() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("k.secret");
    std::fs::write(&path, "s3cr3t-value").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

    let err = FileSecretStore::new(tmp.path())
        .get(&name("k"))
        .unwrap_err();
    assert!(
        matches!(err, SecretError::InsecurePermissions { .. }),
        "{err}"
    );
    assert!(!err.to_string().contains("s3cr3t-value"));
}

#[cfg(unix)]
#[test]
fn file_store_refuses_symlinks() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let tmp = tempfile::tempdir().unwrap();
    let target = tmp.path().join("elsewhere");
    std::fs::write(&target, "stolen").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    symlink(&target, tmp.path().join("k.secret")).unwrap();

    assert!(FileSecretStore::new(tmp.path()).get(&name("k")).is_err());
}

#[cfg(unix)]
#[test]
fn file_store_refuses_a_directory_in_place_of_a_file() {
    let tmp = tempfile::tempdir().unwrap();
    std::fs::create_dir(tmp.path().join("k.secret")).unwrap();
    assert!(FileSecretStore::new(tmp.path()).get(&name("k")).is_err());
}

#[cfg(unix)]
#[test]
fn file_store_strips_one_trailing_newline_only() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    for (content, expected) in [
        ("abc\n", "abc"),
        ("abc\r\n", "abc"),
        ("abc\n\n", "abc\n"),
        ("abc", "abc"),
    ] {
        let path = tmp.path().join("k.secret");
        std::fs::write(&path, content).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        let got = FileSecretStore::new(tmp.path())
            .get(&name("k"))
            .unwrap()
            .unwrap();
        assert_eq!(got.expose(), expected, "{content:?}");
    }
}

#[test]
fn file_store_rejects_oversize_on_write() {
    let tmp = tempfile::tempdir().unwrap();
    let store = FileSecretStore::new(tmp.path());
    let too_big = "x".repeat(MAX_SECRET_BYTES + 1);
    assert!(matches!(
        store.set(&name("k"), &too_big),
        Err(SecretError::TooLarge)
    ));
    assert_eq!(store.get(&name("k")).unwrap(), None);
    store
        .set(&name("k"), &"x".repeat(MAX_SECRET_BYTES))
        .unwrap();
}

#[cfg(unix)]
#[test]
fn file_store_rejects_oversize_on_read() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("k.secret");
    std::fs::write(&path, "x".repeat(MAX_SECRET_BYTES + 1)).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(matches!(
        FileSecretStore::new(tmp.path()).get(&name("k")),
        Err(SecretError::TooLarge)
    ));
}

#[cfg(unix)]
#[test]
fn file_store_rejects_non_utf8() {
    use std::os::unix::fs::PermissionsExt;
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path().join("k.secret");
    std::fs::write(&path, [0xff, 0xfe, 0x00]).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
    assert!(matches!(
        FileSecretStore::new(tmp.path()).get(&name("k")),
        Err(SecretError::NotUtf8)
    ));
}

// ------------------------------------------------------------------- env

#[test]
fn env_store_maps_name_to_prefixed_uppercase_variable() {
    assert_eq!(
        EnvSecretStore::var_name(&name("facebook_vault_key")),
        "RUSTSALE_SECRET_FACEBOOK_VAULT_KEY"
    );
    let store = env_store(&[("RUSTSALE_SECRET_FACEBOOK_VAULT_KEY", "abc")]);
    assert_eq!(
        store
            .get(&name("facebook_vault_key"))
            .unwrap()
            .unwrap()
            .expose(),
        "abc"
    );
    assert_eq!(store.backend(), SecretBackend::Env);
}

#[test]
fn env_store_treats_missing_and_empty_as_absent() {
    let store = env_store(&[("RUSTSALE_SECRET_EMPTY", "")]);
    assert_eq!(store.get(&name("empty")).unwrap(), None);
    assert_eq!(store.get(&name("missing")).unwrap(), None);
}

#[test]
fn env_store_is_read_only() {
    let store = env_store(&[]);
    assert!(matches!(
        store.set(&name("k"), "v"),
        Err(SecretError::ReadOnly { backend: "env" })
    ));
    assert!(matches!(
        store.delete(&name("k")),
        Err(SecretError::ReadOnly { backend: "env" })
    ));
}

#[test]
fn env_store_does_not_read_the_backend_selector_as_a_secret() {
    // `store` is reserved, so RUSTSALE_SECRET_STORE can never be read as a secret.
    assert!(SecretName::new("store").is_err());
}

// ---------------------------------------------------------------- config

#[test]
fn config_defaults_to_keyring_and_data_dir_secrets() {
    let cfg = SecretStoreConfig::resolve(&[], &env_of(&[]), Some(Path::new("/data"))).unwrap();
    assert_eq!(cfg.backend, SecretBackend::Keyring);
    assert_eq!(cfg.secrets_dir.as_deref(), Some(Path::new("/data/secrets")));
    assert_eq!(cfg.keyring_service, DEFAULT_KEYRING_SERVICE);
}

#[test]
fn config_env_selects_backend_and_dir() {
    let env = env_of(&[
        (ENV_SECRET_STORE, "file"),
        (ENV_SECRETS_DIR, "/run/secrets"),
    ]);
    let cfg = SecretStoreConfig::resolve(&[], &env, Some(Path::new("/data"))).unwrap();
    assert_eq!(cfg.backend, SecretBackend::File);
    assert_eq!(cfg.secrets_dir.as_deref(), Some(Path::new("/run/secrets")));
}

#[test]
fn config_flag_beats_env_in_both_forms() {
    let env = env_of(&[(ENV_SECRET_STORE, "env"), (ENV_SECRETS_DIR, "/from-env")]);
    let spaced = args(&[
        "worker",
        "--secret-store",
        "file",
        "--secrets-dir",
        "/from-flag",
    ]);
    let cfg = SecretStoreConfig::resolve(&spaced, &env, None).unwrap();
    assert_eq!(cfg.backend, SecretBackend::File);
    assert_eq!(cfg.secrets_dir.as_deref(), Some(Path::new("/from-flag")));

    let joined = args(&["--secret-store=keyring", "--secrets-dir=/x"]);
    let cfg = SecretStoreConfig::resolve(&joined, &env, None).unwrap();
    assert_eq!(cfg.backend, SecretBackend::Keyring);
    assert_eq!(cfg.secrets_dir.as_deref(), Some(Path::new("/x")));
}

#[test]
fn config_ignores_empty_env_and_unrelated_flags() {
    let env = env_of(&[(ENV_SECRET_STORE, "  "), (ENV_SECRETS_DIR, "")]);
    let cfg = SecretStoreConfig::resolve(
        &args(&["--port", "9", "--secret-storex", "y"]),
        &env,
        Some(Path::new("/d")),
    )
    .unwrap();
    assert_eq!(cfg.backend, SecretBackend::Keyring);
    assert_eq!(cfg.secrets_dir.as_deref(), Some(Path::new("/d/secrets")));
}

#[test]
fn config_errors_on_unknown_backend_and_missing_flag_value() {
    let env = env_of(&[(ENV_SECRET_STORE, "vault")]);
    assert!(matches!(
        SecretStoreConfig::resolve(&[], &env, None),
        Err(SecretError::UnknownBackend(_))
    ));
    for bad in [
        args(&["--secret-store"]),
        args(&["--secret-store", "--secrets-dir", "/x"]),
        args(&["--secret-store="]),
    ] {
        assert!(
            matches!(
                SecretStoreConfig::resolve(&bad, &env_of(&[]), None),
                Err(SecretError::MissingArgValue("--secret-store"))
            ),
            "{bad:?}"
        );
    }
}

#[test]
fn config_file_backend_without_any_directory_fails_to_build() {
    let cfg =
        SecretStoreConfig::resolve(&args(&["--secret-store", "file"]), &env_of(&[]), None).unwrap();
    assert!(matches!(cfg.build(), Err(SecretError::NoDataDir)));
}

#[test]
fn config_builds_the_chosen_backend() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().to_string_lossy().into_owned();
    let cfg = SecretStoreConfig::resolve(
        &args(&["--secret-store", "file", "--secrets-dir", &dir]),
        &env_of(&[]),
        None,
    )
    .unwrap();
    let store = cfg.build().unwrap();
    assert_eq!(store.backend(), SecretBackend::File);
    store.set(&name("k"), "v").unwrap();
    assert_eq!(store.get(&name("k")).unwrap().unwrap().expose(), "v");

    let env_cfg =
        SecretStoreConfig::resolve(&args(&["--secret-store=env"]), &env_of(&[]), None).unwrap();
    assert_eq!(env_cfg.build().unwrap().backend(), SecretBackend::Env);
    let keyring_cfg = SecretStoreConfig::resolve(&[], &env_of(&[]), None).unwrap();
    assert_eq!(
        keyring_cfg.build().unwrap().backend(),
        SecretBackend::Keyring
    );
}
