//! The op registry: which `op` names exist, what they may do and which lane runs them.

use crate::outbox::{EventError, Outbox};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

/// Whether an op only reads or also changes state. The app uses the same split for `READ_OPS` in `pool.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Group {
    Read,
    Effect,
}

/// Which worker pool runs an op. `Fast` ops answer in well under 50 ms; `Slow` ops (downloads, scraping, imports)
/// may take minutes and must never delay a `Fast` op or `ping`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    Fast,
    Slow,
}

/// Why an op failed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpError {
    /// An application error shown to the user: `"err":"text"`.
    Domain(String),
    /// A stable error code: `"err":{"code":N,"message":"text"}`.
    Coded { code: i64, message: String },
}

/// The result of an op: one single-line JSON value, or an error.
pub type OpResult = Result<String, OpError>;

/// Sends unsolicited `{"event":...}` lines from inside an op (progress, QR codes, ...).
#[derive(Clone)]
pub struct EventSink {
    outbox: Arc<Outbox>,
}

impl EventSink {
    pub(crate) fn new(outbox: Arc<Outbox>) -> Self {
        Self { outbox }
    }

    /// Queues `{"event":"<name>","data":<data>}`. Never blocks. `name` is kebab-case; `data` is one single-line
    /// JSON value.
    ///
    /// # Errors
    /// See [`EventError`].
    pub fn emit(&self, name: &str, data: &str) -> Result<(), EventError> {
        self.outbox.event(name, data)
    }
}

/// What an op can use.
#[derive(Clone)]
pub struct OpCtx {
    /// The absolute data directory the engine was started with.
    pub data_dir: PathBuf,
    /// Event channel to the supervisor.
    pub events: EventSink,
}

type OpFn = dyn Fn(&OpCtx, &str) -> OpResult + Send + Sync + 'static;

pub(crate) struct Entry {
    pub(crate) group: Group,
    pub(crate) lane: Lane,
    pub(crate) run: Arc<OpFn>,
}

/// Why an op could not be registered.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RegisterError {
    /// The name is empty or longer than 128 bytes.
    BadName,
    /// `ping` is answered by the transport itself.
    Reserved,
    /// The name is already registered.
    Duplicate,
}

/// All ops of the engine.
#[derive(Default)]
pub struct Registry {
    ops: BTreeMap<String, Entry>,
}

impl Registry {
    /// Registers `name`. `f` gets the context and the raw JSON text of the `args` object (`{}` when absent) and
    /// returns one single-line JSON value.
    ///
    /// # Errors
    /// See [`RegisterError`].
    pub fn register<F>(
        &mut self,
        name: &str,
        group: Group,
        lane: Lane,
        f: F,
    ) -> Result<(), RegisterError>
    where
        F: Fn(&OpCtx, &str) -> OpResult + Send + Sync + 'static,
    {
        if name.is_empty() || name.len() > 128 {
            return Err(RegisterError::BadName);
        }
        if name == "ping" {
            return Err(RegisterError::Reserved);
        }
        if self.ops.contains_key(name) {
            return Err(RegisterError::Duplicate);
        }
        self.ops.insert(
            name.to_string(),
            Entry {
                group,
                lane,
                run: Arc::new(f),
            },
        );
        Ok(())
    }

    /// The engine's built-in ops (`engine.info`). Domain ops are added by later slices.
    pub fn with_builtin() -> Self {
        let mut registry = Self::default();
        // The name is not `ping`, not empty and not yet registered, so this cannot fail.
        let _ = registry.register("engine.info", Group::Read, Lane::Fast, |_, _| {
            Ok(format!(
                "{{\"name\":\"rustsale-engine\",\"version\":\"{}\",\"protocol\":1}}",
                env!("CARGO_PKG_VERSION")
            ))
        });
        registry
    }

    pub(crate) fn get(&self, name: &str) -> Option<&Entry> {
        self.ops.get(name)
    }

    /// Read or effect group of an op.
    pub fn group_of(&self, name: &str) -> Option<Group> {
        self.ops.get(name).map(|e| e.group)
    }

    /// Registered op names, sorted.
    pub fn names(&self) -> Vec<&str> {
        self.ops.keys().map(String::as_str).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_bad_reserved_and_duplicate_names() {
        let mut r = Registry::default();
        let f = |_: &OpCtx, _: &str| Ok(String::from("1"));
        assert_eq!(
            r.register("", Group::Read, Lane::Fast, f),
            Err(RegisterError::BadName)
        );
        assert_eq!(
            r.register("ping", Group::Read, Lane::Fast, f),
            Err(RegisterError::Reserved)
        );
        assert_eq!(r.register("a.b", Group::Read, Lane::Fast, f), Ok(()));
        assert_eq!(
            r.register("a.b", Group::Effect, Lane::Slow, f),
            Err(RegisterError::Duplicate)
        );
        assert_eq!(r.group_of("a.b"), Some(Group::Read));
        assert_eq!(r.group_of("nope"), None);
    }

    #[test]
    fn builtin_has_engine_info() {
        let r = Registry::with_builtin();
        assert_eq!(r.names(), vec!["engine.info"]);
        assert!(r.get("engine.info").is_some());
    }
}
