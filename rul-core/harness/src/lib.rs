//! RS-V4 #134 — host harness for hot-compiled CAP_NONE Rul AI rule plugins.
//!
//! The AI Rule & Lead-Triage logic of v3 (`IntentClassifier::classify_heuristics` and
//! `PolicyGate::evaluate_proposed_reply`) lives in `rul-core/src/ai_rules.rls`. This crate:
//!
//! * renders the keyword tables of that plugin from [`tables`] (single source of truth),
//! * compiles `.rls` text in-process (assemble + verify + AOT, no `rul` CLI, no temp `.rl`),
//!   refusing any plugin that is not `cap NONE` ([`plugin::compile_ai_rule_plugin`]),
//! * loads the resulting shared object and calls its C-ABI exports ([`plugin::LoadedPlugin`]),
//! * exposes a typed API with v3-compatible normalisation ([`ai_rules::AiRulesPlugin`]).
//!
//! Until the canonical `rustsale_core.h` / `native/abi_bridge` from #132 lands, the loader here
//! follows the Rul Section 5d (RLFX v1) calling convention directly: every export returns
//! `rul_abi_result_t { int32 status; uint32 reserved; uint64 bits }` and takes buffers as
//! pointers to `{ ptr, byte_len }` slices.

pub mod ai_rules;
pub mod normalize;
pub mod plugin;
pub mod stats;
pub mod tables;

/// Source of the bundled AI rule plugin (`rul-core/src/ai_rules.rls`).
pub const AI_RULES_RLS: &str = include_str!("../../src/ai_rules.rls");
