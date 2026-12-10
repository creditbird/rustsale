//! Public-API safety of AI rule plugins: anything that could run unbounded, needs more than
//! `cap NONE`, or declares a different C signature than the host calls is refused before any
//! code is generated; ABI argument errors and v4 limits come back as errors, never crashes.
//!
//! Trap 70..76 isolation runs crate-internally (`src/plugin_tests.rs`) because the faulty
//! fixture's exports are deliberately not reachable through the public API (B1).

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rustsale_core::ai::IntentClassifier;
use rustsale_rul_harness::ai_rules::{AiRulesPlugin, IntentCode, PolicyContext, MAX_TEXT_BYTES};
use rustsale_rul_harness::plugin::{
    compile_ai_rule_plugin, AiRuleLimit, PluginError, SYM_CLASSIFY, SYM_POLICY,
};
use rustsale_rul_harness::tables::MAX_FORBIDDEN_WORDS;
use rustsale_rul_harness::AI_RULES_RLS;

const FAULTY: &str = include_str!("../fixtures/faulty_ai_rule.rls");
const DIVERGE: &str = include_str!("../fixtures/faulty_diverge_recursion.rls");
const UNBOUNDED: &str = include_str!("../fixtures/unbounded_loop.rls");

#[test]
fn non_cap_none_plugins_are_refused() {
    match compile_ai_rule_plugin(DIVERGE) {
        Err(PluginError::CapabilityNotAllowed(mask)) => assert_ne!(mask, 0),
        other => panic!("DIVERGE plugin must be refused, got {other:?}"),
    }
    // The real rules asking for the clock (or the network) are refused too.
    for cap in ["CLOCK", "NET", "FS_READ"] {
        // Replace the declaration line itself (the header comment also mentions `cap NONE`).
        let source = AI_RULES_RLS.replacen("\ncap NONE\n", &format!("\ncap {cap}\n"), 1);
        assert_ne!(source, AI_RULES_RLS);
        assert!(
            matches!(
                compile_ai_rule_plugin(&source),
                Err(PluginError::CapabilityNotAllowed(m)) if m != 0
            ),
            "cap {cap}"
        );
    }
}

/// B1: a `cap NONE` plugin whose exports are missing or declare another C signature than the
/// host's fixed callers is refused, so `classify_intent` / `policy_decide` can never call an
/// export through the wrong function type.
#[test]
fn plugins_without_the_ai_rule_abi_are_refused() {
    match compile_ai_rule_plugin(FAULTY) {
        Err(PluginError::ExportSignature { sym, reason }) => {
            assert_eq!(sym, SYM_CLASSIFY);
            assert!(reason.contains("not exported"), "{reason}");
        }
        other => panic!("plugin without AI rule exports must be refused, got {other:?}"),
    }
    // Same-named exports with other signatures (f64 -> f64, i64,i64 -> i64): Alice's case of
    // calling `rul_ai_classify_intent` with a scalar where the host passes a slice pointer.
    let renamed = FAULTY
        .replacen("\"rul_fault_contract70\"", "\"rul_ai_classify_intent\"", 1)
        .replacen("\"rul_fault_div72\"", "\"rul_ai_policy_decide\"", 1);
    match compile_ai_rule_plugin(&renamed) {
        Err(PluginError::ExportSignature { sym, reason }) => {
            assert_eq!(sym, SYM_CLASSIFY);
            assert!(reason.contains("expected params=[CallerBufRo]"), "{reason}");
        }
        other => panic!("mismatched signature must be refused, got {other:?}"),
    }
    let only_policy_wrong = AI_RULES_RLS.replacen(
        "params=buf_ro(1),buf_ro(2),buf_ro(3),f64,f64",
        "params=buf_ro(1),buf_ro(2),buf_ro(3),f64,i64",
        1,
    );
    assert_ne!(only_policy_wrong, AI_RULES_RLS);
    match compile_ai_rule_plugin(&only_policy_wrong) {
        Err(PluginError::ExportSignature { sym, .. }) => assert_eq!(sym, SYM_POLICY),
        other => panic!("mismatched policy signature must be refused, got {other:?}"),
    }
}

/// A loop without a `loop_bound` proof never reaches codegen (the verifier verdict itself is
/// asserted crate-internally in `plugin_tests.rs`, since this fixture has no AI rule exports).
#[test]
fn unbounded_loop_is_refused() {
    assert!(compile_ai_rule_plugin(UNBOUNDED).is_err());
}

#[test]
fn malformed_source_is_an_error_not_a_crash() {
    assert!(matches!(
        compile_ai_rule_plugin("cap NONE\nnode $x = Bogus"),
        Err(PluginError::Assemble(_))
    ));
    assert!(compile_ai_rule_plugin("").is_err());
}

/// ABI argument validation through the public typed callers: wrong record size and oversized
/// text are refused by the export prologue (negative status) or by the host before the call.
#[test]
fn abi_argument_errors_are_reported() {
    let image = compile_ai_rule_plugin(AI_RULES_RLS)
        .unwrap()
        .load()
        .unwrap();
    let r = image
        .policy_decide(b"ok", b"ok", &[0_i64; 7], 0.9, 0.75)
        .unwrap();
    assert!(r.status < 0, "status {}", r.status);
    assert!(matches!(r.ok_bits(), Err(PluginError::AbiStatus(s)) if s < 0));
    let r = image
        .policy_decide(b"ok", b"ok", &[0_i64; 9], 0.9, 0.75)
        .unwrap();
    assert!(r.status < 0, "status {}", r.status);

    let huge = "a".repeat(MAX_TEXT_BYTES + 1);
    let oversized = image.classify_intent(huge.as_bytes()).unwrap();
    assert!(oversized.status < 0, "status {}", oversized.status);

    // Exactly at the limit is accepted.
    let rules = AiRulesPlugin::bundled().unwrap();
    let max = "a".repeat(MAX_TEXT_BYTES);
    assert_eq!(
        rules.classify(&max).unwrap().intent,
        IntentCode::GeneralInquiry
    );
    assert_eq!(
        rules.classify("hủy nhận tin").unwrap().intent,
        IntentCode::Unsubscribe
    );
}

/// Alice N2: limits that v3 does not have return a clear, stable code (never a silent
/// refusal) so the host answers with the v3 core instead.
#[test]
fn v4_limits_report_a_fallback_code_and_v3_still_answers() {
    let rules = AiRulesPlugin::bundled().unwrap();

    // Input bytes: v3 classifies any length.
    let long = format!("{} giá bao nhiêu", "a".repeat(MAX_TEXT_BYTES));
    let err = rules.classify(&long).unwrap_err();
    assert_eq!(err.exceeded_limit(), Some(AiRuleLimit::InputBytes));
    assert!(
        err.to_string().starts_with("AI_RULE_LIMIT_INPUT_BYTES"),
        "{err}"
    );
    assert_eq!(
        IntentClassifier::classify_heuristics(&long).intent.as_str(),
        "asking_price",
        "v3 fallback answers the same request"
    );
    let ctx = PolicyContext::v3_default(IntentCode::GeneralInquiry, 0.9);
    assert_eq!(
        rules.decide(&long, &ctx).unwrap_err().exceeded_limit(),
        Some(AiRuleLimit::InputBytes)
    );

    // Forbidden word count: v3 accepts any number of words.
    let words: Vec<String> = (0..=MAX_FORBIDDEN_WORDS).map(|i| format!("w{i}")).collect();
    let err = AiRulesPlugin::with_forbidden_words(&words).unwrap_err();
    assert_eq!(err.exceeded_limit(), Some(AiRuleLimit::ForbiddenWordCount));
    assert!(AiRulesPlugin::with_forbidden_words(&words[..MAX_FORBIDDEN_WORDS]).is_ok());

    // Forbidden word length: empty or longer than 255 bytes.
    for bad in [String::new(), "x".repeat(256)] {
        let err = AiRulesPlugin::with_forbidden_words(&[bad]).unwrap_err();
        assert_eq!(err.exceeded_limit(), Some(AiRuleLimit::ForbiddenWordLength));
    }

    assert_eq!(AiRuleLimit::InputBytes.code(), "AI_RULE_LIMIT_INPUT_BYTES");
    assert_eq!(
        AiRuleLimit::ForbiddenWordCount.code(),
        "AI_RULE_LIMIT_FORBIDDEN_WORD_COUNT"
    );
    assert_eq!(
        AiRuleLimit::ForbiddenWordLength.code(),
        "AI_RULE_LIMIT_FORBIDDEN_WORD_LENGTH"
    );
    // Traps and ABI errors are not limits.
    assert_eq!(PluginError::AbiStatus(-3).exceeded_limit(), None);
}
