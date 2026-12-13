//! `rustsale-engine`: the long-lived sidecar of RustSale v4 (RS-V4 #182).
//!
//! The app (NSH TSX, no Rust) spawns one engine per run and talks to it in NDJSON over stdin/stdout, with the
//! framing of `docs/v4/WORKER_PROTOCOL.md` (section 8 lists what differs from the Rul worker). This crate is the
//! transport only: line framing ([`frame`]), request parsing and reply building ([`proto`]), one ordered writer for
//! replies and events ([`outbox`]), the op registry and the two worker lanes ([`dispatch`], [`transport`]), the
//! data-dir lock ([`lock`]) and the command line ([`cli`]). The business ops (Facebook, catalog, Zalo, ...) are
//! registered on top of it by later PRs.
//!
//! stdout carries the protocol and nothing else; diagnostics go to stderr.

#![forbid(unsafe_code)]
#![deny(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::print_stdout
)]
#![cfg_attr(
    test,
    allow(
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::panic,
        clippy::indexing_slicing
    )
)]

pub mod cli;
pub mod core_host;
pub mod data_harden;
pub mod dispatch;
pub mod frame;
pub mod license;
pub mod lock;
pub mod media_spool;
pub mod net1;
pub mod outbox;
pub mod outbox_ops;
pub mod proto;
pub mod scraper_ops;
pub mod transport;
pub mod util_smtp_xlsx;
pub mod whatsapp_ops;
pub mod zalo_ops;

/// Test helpers for the owner-only permission tests (process umask, mode of a path).
#[cfg(all(test, unix))]
pub(crate) mod test_perms;

pub use dispatch::{EventSink, Group, Lane, OpCtx, OpError, OpResult, Registry};
pub use transport::{serve, serve_with_on_start, Config};

/// Process exit codes (BSD `sysexits.h` where one fits).
pub mod exit {
    /// Clean shutdown: stdin reached EOF.
    pub const OK: u8 = 0;
    /// Bad command line.
    pub const USAGE: u8 = 64;
    /// stdin/stdout failed.
    pub const IO: u8 = 74;
    /// Another engine holds `engine.lock` in the data dir. The supervisor treats it as fatal (no restart loop).
    pub const LOCK_BUSY: u8 = 75;
    /// The data dir is missing or not usable.
    pub const CONFIG: u8 = 78;
}
