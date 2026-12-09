//! A faulty AI rule plugin must return `rul_abi_result_t.status` 70..76 to the host and leave
//! the host (and the plugin) usable afterwards. Plugins that could run unbounded or need more
//! than `cap NONE` are refused before any code is generated.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rustsale_rul_harness::ai_rules::{AiRulesPlugin, IntentCode, PolicyContext, SYM_POLICY};
use rustsale_rul_harness::plugin::{
    compile_ai_rule_plugin, compile_rls, LoadedPlugin, PluginError, Trap,
};

const FAULTY: &str = include_str!("../fixtures/faulty_ai_rule.rls");
const DIVERGE: &str = include_str!("../fixtures/faulty_diverge_recursion.rls");
const UNBOUNDED: &str = include_str!("../fixtures/unbounded_loop.rls");

fn faulty() -> LoadedPlugin {
    let compiled = compile_ai_rule_plugin(FAULTY).expect("faulty fixture is valid CAP_NONE");
    assert_eq!(compiled.capability_mask(), 0);
    compiled
        .load(&std::env::temp_dir())
        .expect("load faulty plugin")
}

fn trap_of(r: rustsale_rul_harness::plugin::RulAbiResult) -> Trap {
    match r.ok_bits() {
        Err(PluginError::Trapped(t)) => t,
        other => panic!("expected a trap, got {other:?} ({r:?})"),
    }
}

/// Every trap reachable under CAP_NONE, each followed by a valid call on the same image.
#[test]
fn each_trap_is_reported_and_host_keeps_running() {
    let p = faulty();
    let text = b"gia bao nhieu";
    let mut pinned = [0_i64; 4];

    // 70: contract (NaN score)
    let r = p.call_f64("rul_fault_contract70", f64::NAN).unwrap();
    assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
    let ok = p.call_f64("rul_fault_contract70", 1.5).unwrap();
    assert_eq!((ok.status, f64::from_bits(ok.ok_bits().unwrap())), (0, 1.5));

    // 70: loop_bound exceeded at runtime
    let r = p.call_i64("rul_fault_loop_bound70", 100).unwrap();
    assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
    assert_eq!(
        p.call_i64("rul_fault_loop_bound70", 5)
            .unwrap()
            .ok_bits()
            .unwrap(),
        5
    );

    // 71: region index out of bounds
    let r = p.call_buf_ro_i64("rul_fault_oob71", text, 10_000).unwrap();
    assert_eq!((r.status, trap_of(r)), (71, Trap::OutOfBounds));
    let r = p.call_buf_ro_i64("rul_fault_oob71", text, -1).unwrap();
    assert_eq!(trap_of(r), Trap::OutOfBounds);
    let ok = p.call_buf_ro_i64("rul_fault_oob71", text, 0).unwrap();
    assert_eq!(ok.ok_bits().unwrap(), u64::from(b'g'));

    // 72: division by zero and i64::MIN / -1
    let r = p.call_i64_i64("rul_fault_div72", 10, 0).unwrap();
    assert_eq!((r.status, trap_of(r)), (72, Trap::IntDivision));
    let r = p.call_i64_i64("rul_fault_div72", i64::MIN, -1).unwrap();
    assert_eq!(trap_of(r), Trap::IntDivision);
    assert_eq!(
        p.call_i64_i64("rul_fault_div72", 10, 2)
            .unwrap()
            .ok_bits()
            .unwrap(),
        5
    );

    // 73: float -> int out of range / NaN
    let r = p.call_f64("rul_fault_cast73", 1e300).unwrap();
    assert_eq!((r.status, trap_of(r)), (73, Trap::CastOutOfRange));
    assert_eq!(
        trap_of(p.call_f64("rul_fault_cast73", f64::NAN).unwrap()),
        Trap::CastOutOfRange
    );
    assert_eq!(
        p.call_f64("rul_fault_cast73", 42.0)
            .unwrap()
            .ok_bits()
            .unwrap(),
        42
    );

    // 74: plugin tries to grow a caller-pinned buffer
    let r = p.call_buf_mut_i64("rul_fault_grow74", &mut pinned).unwrap();
    assert_eq!((r.status, trap_of(r)), (74, Trap::RegionOom));
    assert_eq!(
        pinned, [0; 4],
        "trapped call must not have written the host buffer"
    );

    // 76: indirect call index outside the call table
    let r = p.call_i64("rul_fault_indirect76", 3).unwrap();
    assert_eq!((r.status, trap_of(r)), (76, Trap::IndirectCallOob));
    assert_eq!(
        trap_of(p.call_i64("rul_fault_indirect76", -1).unwrap()),
        Trap::IndirectCallOob
    );
    assert_eq!(
        p.call_i64("rul_fault_indirect76", 0)
            .unwrap()
            .ok_bits()
            .unwrap(),
        42
    );
}

/// Thousands of traps in a row: no leaked state, no crash, valid calls still correct.
#[test]
fn repeated_traps_do_not_degrade_the_host() {
    let p = faulty();
    for i in 0..5_000_i64 {
        assert_eq!(p.call_i64_i64("rul_fault_div72", i, 0).unwrap().status, 72);
        assert_eq!(
            p.call_i64("rul_fault_indirect76", 1 + i).unwrap().status,
            76
        );
        assert_eq!(
            p.call_f64("rul_fault_contract70", f64::INFINITY)
                .unwrap()
                .status,
            70
        );
        assert_eq!(
            p.call_i64_i64("rul_fault_div72", i, 1)
                .unwrap()
                .ok_bits()
                .unwrap(),
            i as u64
        );
    }
    // The real AI rule plugin keeps working in the same process.
    let rules = AiRulesPlugin::bundled(&std::env::temp_dir()).unwrap();
    assert_eq!(
        rules.classify("giá bao nhiêu").unwrap().intent,
        IntentCode::AskingPrice
    );
}

/// 75 (stack depth) needs recursion, which needs `cap DIVERGE`: the AI rule loader refuses it,
/// the generic tooling path can still prove the trap is reported.
#[test]
fn diverge_plugins_are_refused_and_stack_overflow_traps_75() {
    match compile_ai_rule_plugin(DIVERGE) {
        Err(PluginError::CapabilityNotAllowed(mask)) => assert_ne!(mask, 0),
        other => panic!("DIVERGE plugin must be refused, got {other:?}"),
    }
    let p = compile_rls(DIVERGE)
        .unwrap()
        .load(&std::env::temp_dir())
        .unwrap();
    let r = p.call_i64("rul_fault_recurse75", 100_000).unwrap();
    assert_eq!((r.status, trap_of(r)), (75, Trap::StackOverflow));
    assert_eq!(
        p.call_i64("rul_fault_recurse75", 10)
            .unwrap()
            .ok_bits()
            .unwrap(),
        10
    );
}

/// A loop without a `loop_bound` proof never reaches codegen.
#[test]
fn unbounded_loop_is_rejected_at_verify_time() {
    match compile_ai_rule_plugin(UNBOUNDED) {
        // A `Loop` without a `loop_bound` proof is only legal with `cap DIVERGE` (required
        // mask 0x08), so the verifier refuses it in a `cap NONE` plugin.
        Err(PluginError::Compile(msg)) => {
            assert!(msg.contains("MissingCapability { required: 8"), "{msg}");
        }
        other => panic!("unbounded loop must be rejected, got {other:?}"),
    }
}

#[test]
fn malformed_source_is_an_error_not_a_crash() {
    assert!(matches!(
        compile_ai_rule_plugin("cap NONE\nnode $x = Bogus"),
        Err(PluginError::Assemble(_))
    ));
    assert!(compile_ai_rule_plugin("").is_err());
}

/// ABI argument validation: wrong record size and oversized text are refused by the export
/// prologue (negative status) or by the host before the call.
#[test]
fn abi_argument_errors_are_reported() {
    let rules = AiRulesPlugin::bundled(&std::env::temp_dir()).unwrap();
    let short_ctx = [0_i64; 7];
    let r = rules
        .raw()
        .call_ro_ro_i64s_f64_f64(SYM_POLICY, b"ok", b"ok", &short_ctx, 0.9, 0.75)
        .unwrap();
    assert!(r.status < 0, "status {}", r.status);
    assert!(matches!(r.ok_bits(), Err(PluginError::AbiStatus(s)) if s < 0));

    let huge = "a".repeat(262_145);
    let oversized = rules
        .raw()
        .call_buf_ro("rul_ai_classify_intent", huge.as_bytes())
        .unwrap();
    assert!(oversized.status < 0, "status {}", oversized.status);
    assert!(matches!(
        rules.classify(&huge),
        Err(PluginError::InputTooLarge { .. })
    ));
    let ctx = PolicyContext::v3_default(IntentCode::GeneralInquiry, 0.9);
    assert!(matches!(
        rules.decide(&huge, &ctx),
        Err(PluginError::InputTooLarge { .. })
    ));

    // Exactly at the limit is accepted.
    let max = "a".repeat(262_144);
    assert_eq!(
        rules.classify(&max).unwrap().intent,
        IntentCode::GeneralInquiry
    );

    // Missing symbol is a load error, not a crash.
    assert!(matches!(
        rules.raw().call_i64("rul_no_such_export", 1),
        Err(PluginError::Load(_))
    ));
    // Still healthy.
    assert_eq!(
        rules.classify("hủy nhận tin").unwrap().intent,
        IntentCode::Unsubscribe
    );
}
