//! RS-V4 #133 (part B): the `conversations` Rul module.
//!
//! * [`ir`] — a small structured builder that renders Rul `.rls` text;
//! * [`gen`] — region layout and the imported `json_tape` functions;
//! * [`rt`] — the module's runtime library (output writer, strings, numbers, RFC 3339, phones);
//! * [`ops`] — the two C exports and every operation (normalizers, channel parse / filter),
//!   rendered by [`ops::module`] to `rul-core/src/conversations.rls`;
//! * [`plugin`] — links the module with the Rul stdlib `json_tape`, AOT-compiles it to an
//!   `ET_DYN` image and calls its C-ABI exports (used by the parity tests).

pub mod db;
pub mod db_conv;
pub mod gen;
pub mod ir;
pub mod ops;
pub mod plugin;
pub mod rt;
pub mod worker;

/// Path of the generated module, relative to the repository root.
pub const RLS_PATH: &str = "rul-core/src/conversations.rls";
