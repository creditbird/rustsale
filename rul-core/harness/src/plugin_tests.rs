//! Crate-internal plugin tests: trap isolation through the typed fault-fixture loaders of
//! `abi_bridge` (dev-dependency feature `fault-fixtures`), the capability policy of
//! `compile_rls`, and the ABI gate of [`CompiledPlugin::load`].
//!
//! A faulty plugin must return `rul_abi_result_t.status` 70..76 to the host and leave the host
//! (and the plugin) usable afterwards. The staging primitives (memfd seals, private directory,
//! `O_NOFOLLOW`) are tested where they live, in `native/abi_bridge/src/plugin.rs`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use abi_bridge::plugin::fault_fixtures::{DivergePlugin, FaultyPlugin};
use abi_bridge::plugin::stage::is_memfd_mapping;

use super::*;
use crate::ai_rules::{AiRulesPlugin, IntentCode};

const FAULTY: &str = include_str!("../fixtures/faulty_ai_rule.rls");
const DIVERGE: &str = include_str!("../fixtures/faulty_diverge_recursion.rls");
const UNBOUNDED: &str = include_str!("../fixtures/unbounded_loop.rls");

fn faulty_image() -> CompiledPlugin {
    let compiled = compile_rls(FAULTY).expect("faulty fixture is valid CAP_NONE");
    assert_eq!(compiled.capability_mask(), 0);
    compiled
}

fn faulty() -> FaultyPlugin {
    FaultyPlugin::load_image(faulty_image().elf(), &std::env::temp_dir())
        .expect("load faulty plugin")
}

fn trap_of(r: impl Into<RulAbiResult>) -> Trap {
    let r = r.into();
    match r.ok_bits() {
        Err(PluginError::Trapped(t)) => t,
        other => panic!("expected a trap, got {other:?} ({r:?})"),
    }
}

fn ok_bits(r: impl Into<RulAbiResult>) -> u64 {
    r.into().ok_bits().unwrap()
}

/// Every trap reachable under CAP_NONE, each followed by a valid call on the same image.
#[test]
fn each_trap_is_reported_and_host_keeps_running() {
    let p = faulty();
    let text = b"gia bao nhieu";
    let mut pinned = [0_i64; 4];

    // 70: contract (NaN score)
    let r = p.contract70(f64::NAN);
    assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
    let ok = p.contract70(1.5);
    assert_eq!((ok.status, f64::from_bits(ok_bits(ok))), (0, 1.5));

    // 70: loop_bound exceeded at runtime
    let r = p.loop_bound70(100);
    assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
    assert_eq!(ok_bits(p.loop_bound70(5)), 5);

    // 71: region index out of bounds
    let r = p.oob71(text, 10_000).unwrap();
    assert_eq!((r.status, trap_of(r)), (71, Trap::OutOfBounds));
    assert_eq!(trap_of(p.oob71(text, -1).unwrap()), Trap::OutOfBounds);
    assert_eq!(ok_bits(p.oob71(text, 0).unwrap()), u64::from(b'g'));

    // 72: division by zero and i64::MIN / -1
    let r = p.div72(10, 0);
    assert_eq!((r.status, trap_of(r)), (72, Trap::IntDivision));
    assert_eq!(trap_of(p.div72(i64::MIN, -1)), Trap::IntDivision);
    assert_eq!(ok_bits(p.div72(10, 2)), 5);

    // 73: float -> int out of range / NaN
    let r = p.cast73(1e300);
    assert_eq!((r.status, trap_of(r)), (73, Trap::CastOutOfRange));
    assert_eq!(trap_of(p.cast73(f64::NAN)), Trap::CastOutOfRange);
    assert_eq!(ok_bits(p.cast73(42.0)), 42);

    // 74: plugin tries to grow a caller-pinned buffer
    let r = p.grow74(&mut pinned).unwrap();
    assert_eq!((r.status, trap_of(r)), (74, Trap::RegionOom));
    assert_eq!(
        pinned, [0; 4],
        "trapped call must not have written the host buffer"
    );

    // 76: indirect call index outside the call table
    let r = p.indirect76(3);
    assert_eq!((r.status, trap_of(r)), (76, Trap::IndirectCallOob));
    assert_eq!(trap_of(p.indirect76(-1)), Trap::IndirectCallOob);
    assert_eq!(ok_bits(p.indirect76(0)), 42);
}

/// Thousands of traps in a row: no leaked state, no crash, valid calls still correct.
#[test]
fn repeated_traps_do_not_degrade_the_host() {
    let p = faulty();
    for i in 0..5_000_i64 {
        assert_eq!(p.div72(i, 0).status, 72);
        assert_eq!(p.indirect76(1 + i).status, 76);
        assert_eq!(p.contract70(f64::INFINITY).status, 70);
        assert_eq!(ok_bits(p.div72(i, 1)), i as u64);
    }
    // The real AI rule plugin keeps working in the same process.
    let rules = AiRulesPlugin::bundled().unwrap();
    assert_eq!(
        rules.classify("giá bao nhiêu").unwrap().intent,
        IntentCode::AskingPrice
    );
}

/// 75 (stack depth) needs recursion, which needs `cap DIVERGE`: both compile paths refuse it;
/// only the unit-test-only path without the cap policy can prove the trap is reported.
#[test]
fn diverge_plugins_are_refused_and_stack_overflow_traps_75() {
    for refused in [compile_ai_rule_plugin(DIVERGE), compile_rls(DIVERGE)] {
        match refused {
            Err(PluginError::CapabilityNotAllowed(mask)) => {
                assert_eq!(mask, rul::bytecode::CAP_DIVERGE);
            }
            other => panic!("DIVERGE plugin must be refused, got {other:?}"),
        }
    }
    let image = compile_rls_without_cap_policy(DIVERGE).unwrap();
    let p = DivergePlugin::load_image(image.elf(), &std::env::temp_dir()).unwrap();
    let r = p.recurse75(100_000);
    assert_eq!((r.status, trap_of(r)), (75, Trap::StackOverflow));
    assert_eq!(ok_bits(p.recurse75(10)), 10);
}

/// A loop without a `loop_bound` proof never reaches codegen.
#[test]
fn unbounded_loop_is_rejected_at_verify_time() {
    match compile_rls(UNBOUNDED) {
        // A `Loop` without a `loop_bound` proof is only legal with `cap DIVERGE` (required
        // mask 0x08), so the verifier refuses it in a `cap NONE` plugin.
        Err(PluginError::Compile(msg)) => {
            assert!(msg.contains("MissingCapability { required: 8"), "{msg}");
        }
        other => panic!("unbounded loop must be rejected, got {other:?}"),
    }
}

/// B1 (Alice, PR #140): `compile_rls` used to skip the capability policy, so a `cap CLOCK`
/// plugin compiled through it. It now applies the same `cap NONE` policy as the AI rule path.
#[test]
fn compile_rls_refuses_every_capability_but_none() {
    use rul::bytecode::{
        CAP_CLOCK, CAP_DIVERGE, CAP_FFI, CAP_FS_READ, CAP_FS_WRITE, CAP_NET, CAP_NET_RING,
        CAP_STDIO, CAP_TASK,
    };
    for (cap, mask) in [
        ("CLOCK", CAP_CLOCK),
        ("NET", CAP_NET),
        ("FS_READ", CAP_FS_READ),
        ("FS_WRITE", CAP_FS_WRITE),
        ("FFI", CAP_FFI),
        ("STDIO", CAP_STDIO),
        ("TASK", CAP_TASK),
        ("DIVERGE", CAP_DIVERGE),
        ("NET_RING", CAP_NET_RING),
    ] {
        let source = FAULTY.replacen("cap NONE", &format!("cap {cap}"), 1);
        assert_ne!(source, FAULTY);
        match compile_rls(&source) {
            Err(PluginError::CapabilityNotAllowed(got)) => assert_eq!(got, mask, "cap {cap}"),
            other => panic!("cap {cap} must be refused by compile_rls, got {other:?}"),
        }
    }
    // The same source with `cap NONE` compiles.
    assert_eq!(compile_rls(FAULTY).unwrap().capability_mask(), CAP_NONE);
}

/// B1 (PR #140): an image that was not checked against the AI rule ABI never reaches the
/// bridge's typed AI rule calls: `load` refuses it before staging (the faulty fixture has no
/// such exports; a generic `cap NONE` image with a same-named export of another signature
/// would otherwise be UB).
#[test]
fn load_requires_a_checked_ai_rule_image() {
    let image = faulty_image();
    for refused in [
        image.load(),
        image.load_from_private_dir(&std::env::temp_dir()),
    ] {
        match refused {
            Err(PluginError::ExportSignature { sym, .. }) => assert_eq!(sym, SYM_CLASSIFY),
            other => panic!("unchecked image must be refused, got {other:?}"),
        }
    }
    // Below the gate, the bridge itself refuses an image without the AI rule exports at
    // symbol resolution: a load error, not a call with a guessed signature.
    match abi_bridge::AiRulePlugin::load_image(image.elf(), &std::env::temp_dir()) {
        Err(abi_bridge::BridgeError::Symbol { name, .. }) => assert_eq!(name, SYM_CLASSIFY),
        other => panic!("expected a missing-symbol error, got {other:?}"),
    }
}

/// Every fixture image passes the bridge's pre-`dlopen` image check (no interpreter, no
/// DT_NEEDED, no load-time code), and so does the real AI rule plugin.
#[test]
fn rul_aot_images_pass_the_bridge_image_check() {
    abi_bridge::plugin::check_image(faulty_image().elf()).unwrap();
    abi_bridge::plugin::check_image(compile_rls_without_cap_policy(DIVERGE).unwrap().elf())
        .unwrap();
    abi_bridge::plugin::check_image(compile_ai_rule_plugin(crate::AI_RULES_RLS).unwrap().elf())
        .unwrap();
}

/// B2: the default loader uses a memfd that shows up only as an anonymous mapping.
#[test]
fn default_load_is_memfd_backed() {
    let p = faulty();
    assert_eq!(p.backing(), ImageBacking::Memfd);
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
    assert!(maps.lines().any(is_memfd_mapping), "no memfd mapping");
    assert_eq!(ok_bits(p.div72(9, 3)), 3);
    let rules = compile_ai_rule_plugin(crate::AI_RULES_RLS)
        .unwrap()
        .load()
        .unwrap();
    assert_eq!(rules.backing(), ImageBacking::Memfd);
}

/// #149: `F_GET_SEALS` regression for the memfd load path. Every image loaded the default way
/// sits in a memfd that still carries all four seals while it is loaded and called; the
/// private-directory fallback has no memfd.
#[test]
fn memfd_loaded_images_stay_sealed() {
    use abi_bridge::plugin::stage::IMAGE_SEALS;
    let compiled = compile_ai_rule_plugin(crate::AI_RULES_RLS).unwrap();
    let rules = compiled.load().unwrap();
    assert_eq!(rules.backing(), ImageBacking::Memfd);
    assert_eq!(rules.memfd_seals().unwrap().unwrap(), IMAGE_SEALS);
    assert!(rules
        .classify_intent(b"gia bao nhieu")
        .unwrap()
        .ok_bits()
        .is_ok());
    assert_eq!(rules.memfd_seals().unwrap().unwrap(), IMAGE_SEALS);
    let fallback = compiled
        .load_from_private_dir(&std::env::temp_dir())
        .unwrap();
    assert_eq!(fallback.backing(), ImageBacking::PrivateDir);
    assert!(fallback.memfd_seals().is_none());
}
