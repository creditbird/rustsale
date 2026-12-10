//! RS-V4 #134 — host harness for hot-compiled CAP_NONE Rul AI rule plugins.
//!
//! The AI Rule & Lead-Triage logic of v3 (`IntentClassifier::classify_heuristics` and
//! `PolicyGate::evaluate_proposed_reply`) lives in `rul-core/src/ai_rules.rls`. This crate:
//!
//! * renders the keyword tables of that plugin from [`tables`] (single source of truth),
//! * compiles `.rls` text in-process (assemble + verify + AOT, no `rul` CLI, no temp `.rl`),
//!   refusing any plugin that is not `cap NONE` or does not export exactly the AI rule ABI
//!   ([`plugin::compile_ai_rule_plugin`]),
//! * loads the resulting shared object from a sealed memfd (fallback: a fresh `0700` private
//!   directory) and calls only the two known exports with their fixed signatures
//!   ([`plugin::LoadedPlugin::classify_intent`], [`plugin::LoadedPlugin::policy_decide`]),
//! * exposes a typed API with v3-compatible normalisation ([`ai_rules::AiRulesPlugin`]).
//!
//! Until the canonical `rustsale_core.h` / `native/abi_bridge` from #132 lands, the loader here
//! follows the Rul Section 5d (RLFX v1) calling convention directly: every export returns
//! `rul_abi_result_t { int32 status; uint32 reserved; uint64 bits }` and takes buffers as
//! pointers to `{ ptr, byte_len }` slices.
//!
//! # Safe API boundary
//!
//! Every public call is sound for any input: the symbol names and C signatures are fixed by
//! the crate and checked against the plugin's export metadata at compile time.
//!
//! ```
//! use rustsale_rul_harness::ai_rules::{AiRulesPlugin, IntentCode};
//!
//! let rules = AiRulesPlugin::bundled()?;
//! assert_eq!(rules.classify("giá bao nhiêu")?.intent, IntentCode::AskingPrice);
//! # Ok::<(), rustsale_rul_harness::plugin::PluginError>(())
//! ```
//!
//! Calling an arbitrary export with a caller-chosen signature is not part of the API (B1, PR
//! #140). The exact misuse from that review does not compile:
//!
//! ```compile_fail
//! use rustsale_rul_harness::plugin::{compile_ai_rule_plugin, SYM_CLASSIFY};
//! use rustsale_rul_harness::AI_RULES_RLS;
//!
//! let loaded = compile_ai_rule_plugin(AI_RULES_RLS).unwrap().load().unwrap();
//! let _ = loaded.call_i64(SYM_CLASSIFY, 0x1000); // classify takes a buffer, not an i64
//! ```
//!
//! nor does reaching the raw loaded library behind the typed wrapper:
//!
//! ```compile_fail
//! use rustsale_rul_harness::ai_rules::AiRulesPlugin;
//!
//! let rules = AiRulesPlugin::bundled().unwrap();
//! let _ = rules.raw();
//! ```
//!
//! nor compiling a plugin outside the capability / ABI policy:
//!
//! ```compile_fail
//! use rustsale_rul_harness::plugin::compile_rls;
//! ```

pub mod ai_rules;
pub mod normalize;
pub mod plugin;
pub mod stats;
pub mod tables;

/// Source of the bundled AI rule plugin (`rul-core/src/ai_rules.rls`).
pub const AI_RULES_RLS: &str = include_str!("../../src/ai_rules.rls");
