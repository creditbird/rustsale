//! Local Facebook Page token vault: AES-256-GCM authenticated encryption with
//! a master key held in the process `SecretStore` (OS keyring, environment or
//! 0600 file, see `crate::secret_store`). Tokens never exist on disk in
//! plaintext; the store holds only the base64-encoded 32-byte master key.
//!
//! Ciphertexts are bound to their row context (channel_account_id + page_id)
//! via AES-GCM associated data, so swapping a valid ciphertext between rows
//! fails authentication.
//!
//! First-use key initialization is serialized across processes with an
//! advisory file lock (re-read after acquisition), and cached process-locally
//! via `OnceLock`; see [`FacebookTokenVault::master_key`].
use crate::secret_store::{self, SecretBackend, SecretError, SecretName, SecretStore};
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use anyhow::{anyhow, Result};
use base64::prelude::*;
#[cfg(not(test))]
use fs2::FileExt;
use rusqlite::{params, Connection, OptionalExtension};
#[cfg(not(test))]
use std::fs::{File, OpenOptions};
#[cfg(not(test))]
use std::sync::OnceLock;

/// Name of the master key in the secret store. With the `env` backend the key
/// is read from `RUSTSALE_SECRET_FACEBOOK_VAULT_KEY`. The keyring service
/// (`rustsale-v3-dev`) is defined in `secret_store`.
const VAULT_KEY_SECRET: &str = "facebook_vault_key";

/// Deterministic key used by unit tests so the FULL public API path
/// (upsert -> store -> get_valid_page_token) runs without an OS keyring.
#[cfg(test)]
const KEY: [u8; 32] = [7u8; 32];

/// Planned public façade. All state lives in the secret store + local SQLite;
/// the zero-sized type exists so callers bind to the planned API surface.
pub struct FacebookTokenVault;

impl FacebookTokenVault {
    /// Deterministic-key override so unit tests exercise the FULL public API
    /// (upsert -> store -> get_valid_page_token) without an OS keyring or
    /// cross-process lock file dependency.
    #[cfg(test)]
    fn master_key() -> Result<[u8; 32]> {
        Ok(KEY)
    }

    /// Loads (or lazily creates) the 32-byte vault master key from the process
    /// secret store.
    ///
    /// Concurrency model:
    /// - Process-local fast path via `OnceLock` (success-only caching, so a
    ///   transient store failure on first call can be retried).
    /// - CROSS-PROCESS safety via an exclusive advisory file lock held around
    ///   the entire create-or-load critical section. After acquiring the lock,
    ///   the store is RE-READ so a process that raced us and created the key
    ///   first wins; we adopt theirs instead of generating a competing one.
    ///   This removes the documented orphaned-ciphertext failure mode without
    ///   requiring single-instance enforcement at the application layer.
    #[cfg(not(test))]
    fn master_key() -> Result<[u8; 32]> {
        static PROCESS_KEY: OnceLock<[u8; 32]> = OnceLock::new();
        if let Some(k) = PROCESS_KEY.get() {
            return Ok(*k);
        }
        let store = secret_store::process_store()
            .map_err(|e| anyhow!("Secret store is not available: {}", e))?;
        let key = Self::load_or_create_key_cross_process(store.as_ref())?;
        let _ = PROCESS_KEY.set(key);
        Ok(key)
    }

    /// Row-context binding: ciphertext from one Page/account cannot be
    /// substituted into another row.
    fn aad(channel_account_id: i64, page_id: &str) -> Vec<u8> {
        let mut aad = Vec::with_capacity(8 + page_id.len());
        aad.extend_from_slice(&channel_account_id.to_le_bytes());
        aad.extend_from_slice(page_id.as_bytes());
        aad
    }

    /// Cross-process critical section: hold an exclusive advisory lock on a
    /// PER-USER PRIVATE lock file while touching the secret store, then RE-READ
    /// before any generation so the first creator wins deterministically.
    ///
    /// The lock lives under the data directory (`RUSTSALE_DATA_DIR`, default
    /// ~/.local/share/rustsale-v3-dev on Linux), never in the shared /tmp namespace:
    /// unrelated OS users can neither reach nor pre-create/symlink-replace it,
    /// closing the insecure-temporary-file class of issues.
    #[cfg(not(test))]
    fn vault_lock_path() -> Result<std::path::PathBuf> {
        let dir = secret_store::default_data_dir()
            .map_err(|e| anyhow!("Could not resolve the data directory: {}", e))?;
        std::fs::create_dir_all(&dir)
            .map_err(|e| anyhow!("Failed to create vault directory {}: {}", dir.display(), e))?;
        Ok(dir.join("facebook-vault.lock"))
    }

    #[cfg(not(test))]
    fn load_or_create_key_cross_process(store: &dyn SecretStore) -> Result<[u8; 32]> {
        let lock_path = Self::vault_lock_path()?;
        let file: File = OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&lock_path)
            .map_err(|e| {
                anyhow!(
                    "Failed to open vault lock file {}: {}",
                    lock_path.display(),
                    e
                )
            })?;
        // Blocking exclusive lock: the loser waits, then re-reads below and
        // adopts the winner's key.
        file.lock_exclusive()
            .map_err(|e| anyhow!("Failed to acquire vault lock: {}", e))?;

        let result = Self::load_or_create_key(store);

        // Release best-effort; OS releases on process exit regardless.
        let _ = file.unlock();

        result
    }

    /// Reads the master key from `store`, or generates and stores a new one.
    /// The caller serializes concurrent processes (see the file lock above).
    fn load_or_create_key(store: &dyn SecretStore) -> Result<[u8; 32]> {
        let name = SecretName::new(VAULT_KEY_SECRET)
            .map_err(|e| anyhow!("Invalid vault key name: {}", e))?;
        let existing = store
            .get(&name)
            .map_err(|e| anyhow!("Secret store access failed: {}", e))?;
        if let Some(secret) = existing {
            let decoded = BASE64_STANDARD
                .decode(secret.expose().trim())
                .map_err(|e| anyhow!("Invalid base64 in vault master key: {}", e))?;
            let key: [u8; 32] = decoded
                .try_into()
                .map_err(|_| anyhow!("Vault master key length is not 32 bytes"))?;
            return Ok(key);
        }

        // A read-only store (env) cannot hold a key we generate: a key that
        // lives only in memory would orphan every token encrypted with it.
        if store.backend() == SecretBackend::Env {
            return Err(anyhow!(
                "Vault master key is not set: provide {} (base64 of 32 random bytes), \
                 or use --secret-store file",
                secret_store::EnvSecretStore::var_name(&name)
            ));
        }
        let mut key = [0u8; 32];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut key);
        store
            .set(&name, &BASE64_STANDARD.encode(key))
            .map_err(|e| match e {
                SecretError::ReadOnly { .. } => anyhow!(
                    "Secret store is read-only: provide {}",
                    secret_store::EnvSecretStore::var_name(&name)
                ),
                other => anyhow!("Failed to persist vault master key: {}", other),
            })?;
        Ok(key)
    }

    fn seal(key: &[u8; 32], aad: &[u8], plain_token: &str) -> Result<String> {
        let cipher =
            Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("AES-256-GCM init error: {}", e))?;
        let mut nonce_bytes = [0u8; 12];
        rand::RngCore::fill_bytes(&mut rand::thread_rng(), &mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let payload = Payload {
            msg: plain_token.as_bytes(),
            aad,
        };
        let ciphertext = cipher
            .encrypt(nonce, payload)
            .map_err(|e| anyhow!("Token encryption error: {}", e))?;
        let mut combined = Vec::with_capacity(12 + ciphertext.len());
        combined.extend_from_slice(&nonce_bytes);
        combined.extend_from_slice(&ciphertext);
        Ok(BASE64_STANDARD.encode(combined))
    }

    fn open(key: &[u8; 32], aad: &[u8], ciphertext_b64: &str) -> Result<String> {
        let raw = BASE64_STANDARD
            .decode(ciphertext_b64.trim())
            .map_err(|e| anyhow!("Base64 decode failed: {}", e))?;
        if raw.len() < 12 {
            return Err(anyhow!("Ciphertext payload too short for nonce"));
        }
        let (nonce_bytes, encrypted_payload) = raw.split_at(12);
        let cipher = Aes256Gcm::new_from_slice(key)
            .map_err(|e| anyhow!("AES-256-GCM cipher init error: {}", e))?;
        let nonce = Nonce::from_slice(nonce_bytes);
        let payload = Payload {
            msg: encrypted_payload,
            aad,
        };
        let decrypted_bytes = cipher
            .decrypt(nonce, payload)
            .map_err(|e| anyhow!("AES-256-GCM decryption failed: {}", e))?;
        String::from_utf8(decrypted_bytes)
            .map_err(|e| anyhow!("Decrypted token is not valid UTF-8: {}", e))
    }

    /// Persists an encrypted Page access token keyed by page_id (upsert).
    pub fn encrypt_and_upsert_page_token(
        conn: &Connection,
        channel_account_id: i64,
        page_id: &str,
        plain_token: &str,
        granted_scopes: &[String],
    ) -> Result<()> {
        let key = Self::master_key()?;
        let sealed = Self::seal(&key, &Self::aad(channel_account_id, page_id), plain_token)?;
        let scopes_json =
            serde_json::to_string(granted_scopes).unwrap_or_else(|_| "[]".to_string());
        conn.execute(
            "INSERT INTO facebook_page_tokens (channel_account_id, page_id, access_token_encrypted, token_status, granted_scopes_json, created_at, updated_at)
             VALUES (?1, ?2, ?3, 'valid', ?4, datetime('now'), datetime('now'))
             ON CONFLICT(page_id) DO UPDATE SET
                 channel_account_id = EXCLUDED.channel_account_id,
                 access_token_encrypted = EXCLUDED.access_token_encrypted,
                 token_status = 'valid',
                 granted_scopes_json = EXCLUDED.granted_scopes_json,
                 updated_at = datetime('now')",
            params![channel_account_id, page_id, sealed, scopes_json],
        )
        .map_err(|e| anyhow!("Failed to upsert page token in vault: {}", e))?;
        Ok(())
    }

    /// Retrieves and decrypts the currently-valid Page token for a Page.
    pub fn get_valid_page_token(
        conn: &Connection,
        channel_account_id: i64,
        page_id: &str,
    ) -> Result<String> {
        let encrypted_token: Option<String> = conn
            .query_row(
                "SELECT access_token_encrypted FROM facebook_page_tokens
                 WHERE channel_account_id = ?1 AND page_id = ?2 AND token_status = 'valid'",
                params![channel_account_id, page_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| {
                anyhow!(
                    "DB query failed for channel_account_id {} page_id {}: {}",
                    channel_account_id,
                    page_id,
                    e
                )
            })?;

        let ciphertext = match encrypted_token {
            Some(t) if !t.is_empty() => t,
            _ => {
                return Err(anyhow!(
                    "No valid active token found for channel_account_id: {} page_id: {}",
                    channel_account_id,
                    page_id
                ))
            }
        };

        Self::open(
            &Self::master_key()?,
            &Self::aad(channel_account_id, page_id),
            &ciphertext,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn aad(account: i64, page: &str) -> Vec<u8> {
        FacebookTokenVault::aad(account, page)
    }

    #[test]
    fn encrypt_decrypt_roundtrip_preserves_token() {
        let token = "EAAx9f8example_page_token_🙂";
        let sealed = FacebookTokenVault::seal(&KEY, &aad(10, "page-1"), token).unwrap();
        assert_ne!(sealed, token);
        assert!(!sealed.contains("example"));
        assert_eq!(
            FacebookTokenVault::open(&KEY, &aad(10, "page-1"), &sealed).unwrap(),
            token
        );
    }

    #[test]
    fn unique_nonces_produce_distinct_ciphertexts() {
        let a = FacebookTokenVault::seal(&KEY, &aad(10, "page-1"), "same-token").unwrap();
        let b = FacebookTokenVault::seal(&KEY, &aad(10, "page-1"), "same-token").unwrap();
        assert_ne!(a, b, "random nonce must randomize ciphertext");
    }

    #[test]
    fn tampered_ciphertext_fails_authentication() {
        let sealed = FacebookTokenVault::seal(&KEY, &aad(10, "page-1"), "secret-token").unwrap();
        let mut raw = BASE64_STANDARD.decode(sealed).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 0xFF;
        let tampered = BASE64_STANDARD.encode(raw);
        assert!(FacebookTokenVault::open(&KEY, &aad(10, "page-1"), &tampered).is_err());
    }

    #[test]
    fn wrong_key_fails_authentication() {
        let sealed = FacebookTokenVault::seal(&KEY, &aad(10, "page-1"), "secret-token").unwrap();
        let other_key = [9u8; 32];
        assert!(FacebookTokenVault::open(&other_key, &aad(10, "page-1"), &sealed).is_err());
    }

    #[test]
    fn short_payload_is_rejected() {
        let short = BASE64_STANDARD.encode([0u8; 4]);
        assert!(FacebookTokenVault::open(&KEY, &aad(10, "page-1"), &short).is_err());
    }

    #[test]
    fn ciphertext_substitution_between_pages_fails() {
        // Token encrypted for (account 10, page-A) must not authenticate when
        // presented as (account 10, page-B) or as another account's row.
        let sealed = FacebookTokenVault::seal(&KEY, &aad(10, "page-a"), "token-a").unwrap();
        assert!(FacebookTokenVault::open(&KEY, &aad(10, "page-b"), &sealed).is_err());
        assert!(FacebookTokenVault::open(&KEY, &aad(11, "page-a"), &sealed).is_err());
    }

    #[test]
    fn vault_upsert_then_get_roundtrips_and_rotates() {
        // Minimal standalone table mirrors production columns relevant to the
        // upsert/get contract (unique page_id + status filter).
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE facebook_page_tokens (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                channel_account_id INTEGER NOT NULL,
                page_id TEXT NOT NULL UNIQUE,
                access_token_encrypted TEXT NOT NULL,
                token_status TEXT NOT NULL DEFAULT 'valid' CHECK (token_status IN ('valid', 'invalid', 'expired', 'revoked')),
                granted_scopes_json TEXT NOT NULL DEFAULT '[]',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );",
        )
        .unwrap();

        FacebookTokenVault::encrypt_and_upsert_page_token(
            &conn,
            10,
            "page-1",
            "token-v1",
            &["pages_messaging".to_string()],
        )
        .unwrap();

        // validate storage shape + decryption through
        // the key-injected core against the persisted row.
        let stored: String = conn
            .query_row(
                "SELECT access_token_encrypted FROM facebook_page_tokens WHERE page_id='page-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            FacebookTokenVault::open(&KEY, &aad(10, "page-1"), &stored).unwrap(),
            "token-v1"
        );

        // Rotation replaces ciphertext under the same row.
        FacebookTokenVault::encrypt_and_upsert_page_token(
            &conn,
            10,
            "page-1",
            "token-v2",
            &[
                "pages_messaging".to_string(),
                "pages_manage_posts".to_string(),
            ],
        )
        .unwrap();
        let rotated: String = conn
            .query_row(
                "SELECT access_token_encrypted FROM facebook_page_tokens WHERE page_id='page-1'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            FacebookTokenVault::open(&KEY, &aad(10, "page-1"), &rotated).unwrap(),
            "token-v2"
        );
    }

    // ---- master key persistence through the secret store (RS-V4 #229) ----

    fn key_name() -> SecretName {
        SecretName::new(VAULT_KEY_SECRET).unwrap()
    }

    #[test]
    fn key_is_created_once_then_reused_from_file_store() {
        let tmp = tempfile::tempdir().unwrap();
        let store = secret_store::FileSecretStore::new(tmp.path());
        assert!(store.get(&key_name()).unwrap().is_none());

        let first = FacebookTokenVault::load_or_create_key(&store).unwrap();
        let second = FacebookTokenVault::load_or_create_key(&store).unwrap();
        assert_eq!(first, second, "second call must adopt the stored key");

        let stored = store.get(&key_name()).unwrap().unwrap();
        assert_eq!(BASE64_STANDARD.decode(stored.expose()).unwrap(), first);
    }

    #[test]
    fn key_with_wrong_length_is_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let store = secret_store::FileSecretStore::new(tmp.path());
        store
            .set(&key_name(), &BASE64_STANDARD.encode([1u8; 16]))
            .unwrap();
        let err = FacebookTokenVault::load_or_create_key(&store).unwrap_err();
        assert!(err.to_string().contains("32 bytes"), "{err}");
    }

    #[test]
    fn key_with_invalid_base64_is_rejected_without_leaking_it() {
        let tmp = tempfile::tempdir().unwrap();
        let store = secret_store::FileSecretStore::new(tmp.path());
        store.set(&key_name(), "not base64 !!! s3cr3t").unwrap();
        let err = FacebookTokenVault::load_or_create_key(&store).unwrap_err();
        assert!(!err.to_string().contains("s3cr3t"), "{err}");
    }

    #[test]
    fn env_store_supplies_the_key() {
        let encoded = BASE64_STANDARD.encode([5u8; 32]);
        let store = secret_store::EnvSecretStore::with_lookup(move |var| {
            (var == "RUSTSALE_SECRET_FACEBOOK_VAULT_KEY")
                .then(|| std::ffi::OsString::from(encoded.clone()))
        });
        assert_eq!(
            FacebookTokenVault::load_or_create_key(&store).unwrap(),
            [5u8; 32]
        );
    }

    #[test]
    fn env_store_without_key_names_the_variable_to_set() {
        let store = secret_store::EnvSecretStore::with_lookup(|_| None);
        let err = FacebookTokenVault::load_or_create_key(&store).unwrap_err();
        assert!(
            err.to_string()
                .contains("RUSTSALE_SECRET_FACEBOOK_VAULT_KEY"),
            "{err}"
        );
    }
}
