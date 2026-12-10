//! Crate-internal plugin tests: trap isolation through the (test-only) generic callers, the
//! capability policy of `compile_rls`, and the private-directory staging primitives.
//!
//! A faulty plugin must return `rul_abi_result_t.status` 70..76 to the host and leave the host
//! (and the plugin) usable afterwards.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing,
    clippy::undocumented_unsafe_blocks
)]

use std::os::unix::fs::{symlink, PermissionsExt};

use super::stage::{create_image_file, make_private_dir, PrivateDir};
use super::*;
use crate::ai_rules::{AiRulesPlugin, IntentCode};

const FAULTY: &str = include_str!("../fixtures/faulty_ai_rule.rls");
const DIVERGE: &str = include_str!("../fixtures/faulty_diverge_recursion.rls");
const UNBOUNDED: &str = include_str!("../fixtures/unbounded_loop.rls");

fn faulty() -> LoadedPlugin {
    let compiled = compile_rls(FAULTY).expect("faulty fixture is valid CAP_NONE");
    assert_eq!(compiled.capability_mask(), 0);
    compiled.load().expect("load faulty plugin")
}

fn trap_of(r: RulAbiResult) -> Trap {
    match r.ok_bits() {
        Err(PluginError::Trapped(t)) => t,
        other => panic!("expected a trap, got {other:?} ({r:?})"),
    }
}

fn scratch() -> PrivateDir {
    make_private_dir(&std::env::temp_dir()).expect("mkdtemp scratch dir")
}

/// Every trap reachable under CAP_NONE, each followed by a valid call on the same image.
#[test]
fn each_trap_is_reported_and_host_keeps_running() {
    let p = faulty();
    let text = b"gia bao nhieu";
    let mut pinned = [0_i64; 4];
    // SAFETY (whole test): every symbol is called with the signature declared in
    // fixtures/faulty_ai_rule.rls.
    unsafe {
        // 70: contract (NaN score)
        let r = p.call_f64("rul_fault_contract70", f64::NAN).unwrap();
        assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
        let ok = p.call_f64("rul_fault_contract70", 1.5).unwrap();
        assert_eq!((ok.status, f64::from_bits(ok.ok_bits().unwrap())), (0, 1.5));

        // 70: loop_bound exceeded at runtime
        let r = p.call_i64("rul_fault_loop_bound70", 100).unwrap();
        assert_eq!((r.status, trap_of(r)), (70, Trap::ContractFailed));
        let ok = p.call_i64("rul_fault_loop_bound70", 5).unwrap();
        assert_eq!(ok.ok_bits().unwrap(), 5);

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
        let ok = p.call_i64_i64("rul_fault_div72", 10, 2).unwrap();
        assert_eq!(ok.ok_bits().unwrap(), 5);

        // 73: float -> int out of range / NaN
        let r = p.call_f64("rul_fault_cast73", 1e300).unwrap();
        assert_eq!((r.status, trap_of(r)), (73, Trap::CastOutOfRange));
        let r = p.call_f64("rul_fault_cast73", f64::NAN).unwrap();
        assert_eq!(trap_of(r), Trap::CastOutOfRange);
        let ok = p.call_f64("rul_fault_cast73", 42.0).unwrap();
        assert_eq!(ok.ok_bits().unwrap(), 42);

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
        let r = p.call_i64("rul_fault_indirect76", -1).unwrap();
        assert_eq!(trap_of(r), Trap::IndirectCallOob);
        let ok = p.call_i64("rul_fault_indirect76", 0).unwrap();
        assert_eq!(ok.ok_bits().unwrap(), 42);
    }
}

/// Thousands of traps in a row: no leaked state, no crash, valid calls still correct.
#[test]
fn repeated_traps_do_not_degrade_the_host() {
    let p = faulty();
    for i in 0..5_000_i64 {
        // SAFETY: signatures as declared in the fixture.
        unsafe {
            assert_eq!(p.call_i64_i64("rul_fault_div72", i, 0).unwrap().status, 72);
            assert_eq!(
                p.call_i64("rul_fault_indirect76", 1 + i).unwrap().status,
                76
            );
            let r = p.call_f64("rul_fault_contract70", f64::INFINITY).unwrap();
            assert_eq!(r.status, 70);
            let ok = p.call_i64_i64("rul_fault_div72", i, 1).unwrap();
            assert_eq!(ok.ok_bits().unwrap(), i as u64);
        }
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
    let p = compile_rls_without_cap_policy(DIVERGE)
        .unwrap()
        .load()
        .unwrap();
    // SAFETY: `rul_fault_recurse75` is declared `params=i64 ret=i64`.
    unsafe {
        let r = p.call_i64("rul_fault_recurse75", 100_000).unwrap();
        assert_eq!((r.status, trap_of(r)), (75, Trap::StackOverflow));
        let ok = p.call_i64("rul_fault_recurse75", 10).unwrap();
        assert_eq!(ok.ok_bits().unwrap(), 10);
    }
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

/// B1: an image that was not checked against the AI rule ABI cannot be called through the
/// typed AI rule entry points (the faulty fixture has no such exports; a generic `cap NONE`
/// image with a same-named export of another signature would otherwise be UB).
#[test]
fn typed_calls_require_a_checked_ai_rule_image() {
    let p = faulty();
    assert!(matches!(
        p.classify_intent(b"gia bao nhieu"),
        Err(PluginError::ExportSignature {
            sym: SYM_CLASSIFY,
            ..
        })
    ));
    assert!(matches!(
        p.policy_decide(b"ok", b"ok", &[0; 8], 0.9, 0.75),
        Err(PluginError::ExportSignature {
            sym: SYM_POLICY,
            ..
        })
    ));
    // Missing symbol on the test-only generic path is a load error, not a crash.
    let rules = AiRulesPlugin::bundled().unwrap();
    // SAFETY: the symbol does not exist, so nothing is called.
    let missing = unsafe { rules.raw().call_i64("rul_no_such_export", 1) };
    assert!(matches!(missing, Err(PluginError::Load(_))));
}

/// B2: the fallback directory is fresh, private (0700) and gone after drop.
#[test]
fn private_dir_is_fresh_0700_and_removed() {
    let base = scratch();
    let a = make_private_dir(base.path()).unwrap();
    let b = make_private_dir(base.path()).unwrap();
    assert_ne!(a.path(), b.path());
    for d in [&a, &b] {
        let meta = std::fs::symlink_metadata(d.path()).unwrap();
        assert!(meta.is_dir());
        assert_eq!(
            meta.permissions().mode() & 0o777,
            0o700,
            "{}",
            d.path().display()
        );
        assert!(super::stage::os(d.path()).starts_with(super::stage::os(base.path())));
    }
    let (pa, pb) = (a.path().to_path_buf(), b.path().to_path_buf());
    drop((a, b));
    assert!(!pa.exists() && !pb.exists());
}

/// B2 (Alice's repro, at the primitive): an attacker-planted symlink, dangling symlink or file
/// at the image path is never followed, truncated or overwritten.
#[test]
fn image_file_creation_never_follows_or_truncates() {
    let base = scratch();
    let dir = base.path();
    let victim = dir.join("victim.txt");
    std::fs::write(&victim, b"victim data").unwrap();
    symlink(&victim, dir.join("link.so")).unwrap();
    symlink(dir.join("not-there"), dir.join("dangling.so")).unwrap();
    std::fs::write(dir.join("taken.so"), b"old").unwrap();

    for name in ["link.so", "dangling.so", "taken.so"] {
        let err = create_image_file(dir, name).expect_err(name);
        assert!(
            err.kind() == std::io::ErrorKind::AlreadyExists
                || err.raw_os_error() == Some(libc::ELOOP),
            "{name}: {err:?}"
        );
    }
    assert_eq!(std::fs::read(&victim).unwrap(), b"victim data");
    assert!(
        !dir.join("not-there").exists(),
        "dangling target must not be created"
    );
    assert_eq!(std::fs::read(dir.join("taken.so")).unwrap(), b"old");

    let (path, _file) = create_image_file(dir, "fresh.so").unwrap();
    assert_eq!(
        std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );

    for entry in std::fs::read_dir(dir).unwrap() {
        std::fs::remove_file(entry.unwrap().path()).unwrap();
    }
}

/// Image names are unpredictable (kernel CSPRNG).
#[test]
fn image_names_are_random() {
    let a = super::stage::random_name();
    let b = super::stage::random_name();
    assert_eq!(a.len(), 24);
    assert_ne!(a, b);
}

/// B2: the default loader uses a memfd that shows up only as an anonymous mapping.
#[test]
fn default_load_is_memfd_backed() {
    let p = faulty();
    assert_eq!(p.backing(), ImageBacking::Memfd);
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
    assert!(
        maps.lines().any(super::stage::is_memfd_mapping),
        "no memfd mapping"
    );
    // SAFETY: `rul_fault_div72` is declared `params=i64,i64 ret=i64`.
    let ok = unsafe { p.call_i64_i64("rul_fault_div72", 9, 3) }.unwrap();
    assert_eq!(ok.ok_bits().unwrap(), 3);
}
