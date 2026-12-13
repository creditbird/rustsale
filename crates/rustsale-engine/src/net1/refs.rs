//! `pageRef` handles: the Page access token stays in this process (RAM only) and the app holds a random
//! handle instead, so the token never crosses NDJSON (`docs/v4/net1-move-to-engine.md`, Q1).

use rand::rngs::OsRng;
use rand::RngCore;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

/// A handle lives 15 minutes from creation (not sliding).
pub const REF_TTL: Duration = Duration::from_secs(15 * 60);
/// Live handles at most; the oldest is evicted first.
pub const MAX_REFS: usize = 256;

/// A string that never prints itself.
#[derive(Clone)]
pub struct Token(String);

impl Token {
    pub fn new(value: String) -> Self {
        Self(value)
    }
    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for Token {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Token(..)")
    }
}

/// What a handle stands for.
#[derive(Debug, Clone)]
pub struct PageEntry {
    pub page_id: String,
    pub page_name: String,
    pub avatar_url: Option<String>,
    pub token: Token,
    /// Scopes `discoverPages` computed (tasks intersected with the app's permissions).
    pub scopes: Vec<String>,
}

struct Slot {
    entry: PageEntry,
    created: Instant,
    user: [u8; 32],
}

#[derive(Default)]
struct Inner {
    map: HashMap<String, Slot>,
    order: VecDeque<String>,
}

/// The handle table. Never written to disk or logs.
pub struct PageRefTable {
    ttl: Duration,
    max: usize,
    inner: Mutex<Inner>,
}

impl Default for PageRefTable {
    fn default() -> Self {
        Self::with_limits(REF_TTL, MAX_REFS)
    }
}

/// Digest of the user token a handle was created from (the token itself is not kept in the table twice).
pub fn user_binding(user_token: &str) -> [u8; 32] {
    Sha256::digest(user_token.as_bytes()).into()
}

impl PageRefTable {
    pub fn with_limits(ttl: Duration, max: usize) -> Self {
        Self {
            ttl,
            max: max.max(1),
            inner: Mutex::new(Inner::default()),
        }
    }

    /// Replaces every handle made from the same user token (a new discovery supersedes the old one), then stores
    /// `entry` under a fresh 128-bit handle from the OS CSPRNG. `None` only when the OS has no randomness.
    pub fn insert_batch(
        &self,
        user: [u8; 32],
        entries: Vec<PageEntry>,
    ) -> Option<Vec<(String, PageEntry)>> {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        self.purge_expired(&mut inner);
        let stale: Vec<String> = inner
            .map
            .iter()
            .filter(|(_, s)| s.user == user)
            .map(|(k, _)| k.clone())
            .collect();
        for key in stale {
            Self::remove_key(&mut inner, &key);
        }
        let mut out = Vec::with_capacity(entries.len());
        for entry in entries {
            let key = new_handle()?;
            while inner.map.len() >= self.max {
                match inner.order.pop_front() {
                    Some(oldest) => {
                        inner.map.remove(&oldest);
                    }
                    None => break,
                }
            }
            inner.order.push_back(key.clone());
            inner.map.insert(
                key.clone(),
                Slot {
                    entry: entry.clone(),
                    created: Instant::now(),
                    user,
                },
            );
            out.push((key, entry));
        }
        Some(out)
    }

    /// The entry behind `handle`, or `None` when unknown or older than the TTL.
    pub fn get(&self, handle: &str) -> Option<PageEntry> {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        self.purge_expired(&mut inner);
        inner.map.get(handle).map(|s| s.entry.clone())
    }

    /// Forgets `handle` (after a successful save).
    pub fn remove(&self, handle: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        Self::remove_key(&mut inner, handle);
    }

    /// Live handles.
    pub fn len(&self) -> usize {
        let mut inner = self.inner.lock().unwrap_or_else(PoisonError::into_inner);
        self.purge_expired(&mut inner);
        inner.map.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    fn purge_expired(&self, inner: &mut Inner) {
        let ttl = self.ttl;
        let expired: Vec<String> = inner
            .map
            .iter()
            .filter(|(_, s)| s.created.elapsed() >= ttl)
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            Self::remove_key(inner, &key);
        }
    }

    fn remove_key(inner: &mut Inner, key: &str) {
        inner.map.remove(key);
        inner.order.retain(|k| k != key);
    }
}

fn new_handle() -> Option<String> {
    let mut bytes = [0u8; 16];
    OsRng.try_fill_bytes(&mut bytes).ok()?;
    let mut out = String::with_capacity(35);
    out.push_str("pr_");
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str) -> PageEntry {
        PageEntry {
            page_id: id.to_string(),
            page_name: format!("Page {id}"),
            avatar_url: None,
            token: Token::new(format!("tok-{id}")),
            scopes: vec!["pages_show_list".to_string()],
        }
    }

    #[test]
    fn handles_are_random_128_bit_hex_and_never_hold_the_token() {
        let table = PageRefTable::default();
        let got = table
            .insert_batch(user_binding("u"), vec![entry("1"), entry("2")])
            .unwrap();
        assert_eq!(got.len(), 2);
        for (handle, _) in &got {
            assert!(handle.starts_with("pr_") && handle.len() == 3 + 32);
            assert!(!handle.contains("tok-"));
        }
        assert_ne!(got[0].0, got[1].0);
        assert_eq!(table.get(&got[0].0).unwrap().page_id, "1");
        assert!(table.get("pr_unknown").is_none());
    }

    #[test]
    fn handle_expires_at_the_ttl_without_sliding() {
        let table = PageRefTable::with_limits(Duration::from_millis(60), 8);
        let got = table
            .insert_batch(user_binding("u"), vec![entry("1")])
            .unwrap();
        let handle = got[0].0.clone();
        std::thread::sleep(Duration::from_millis(40));
        assert!(
            table.get(&handle).is_some(),
            "a read must not extend the life"
        );
        std::thread::sleep(Duration::from_millis(40));
        assert!(table.get(&handle).is_none());
        assert!(table.is_empty());
    }

    #[test]
    fn evicts_the_oldest_beyond_the_cap_and_supersedes_the_same_user() {
        let table = PageRefTable::with_limits(REF_TTL, 2);
        let a = table
            .insert_batch(user_binding("a"), vec![entry("1")])
            .unwrap();
        let b = table
            .insert_batch(user_binding("b"), vec![entry("2")])
            .unwrap();
        let c = table
            .insert_batch(user_binding("c"), vec![entry("3")])
            .unwrap();
        assert!(table.get(&a[0].0).is_none(), "oldest evicted");
        assert!(table.get(&b[0].0).is_some() && table.get(&c[0].0).is_some());
        // Same user again: the previous handles are gone.
        let b2 = table
            .insert_batch(user_binding("b"), vec![entry("2")])
            .unwrap();
        assert!(table.get(&b[0].0).is_none());
        assert!(table.get(&b2[0].0).is_some());
        assert_eq!(table.len(), 2);
    }

    #[test]
    fn token_debug_does_not_print_the_value() {
        assert!(!format!("{:?}", entry("1")).contains("tok-1"));
    }
}
