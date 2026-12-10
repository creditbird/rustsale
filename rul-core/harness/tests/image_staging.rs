//! B2 (Alice, PR #140): plugin images are staged without predictable paths. The default loader
//! uses a sealed memfd (nothing on any filesystem); the private-directory fallback never
//! follows or overwrites anything planted next to it, and leaves nothing behind.
//!
//! One test function on purpose: it counts open descriptors and directory entries, which
//! other tests running in parallel threads would disturb.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};

use rustsale_rul_harness::ai_rules::{AiRulesPlugin, IntentCode, PolicyContext};
use rustsale_rul_harness::plugin::{compile_ai_rule_plugin, ImageBacking};
use rustsale_rul_harness::AI_RULES_RLS;

fn fresh_dir(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("rsv4-134-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn entries(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    v.sort();
    v
}

fn open_fds() -> usize {
    std::fs::read_dir("/proc/self/fd").unwrap().count()
}

#[test]
fn images_are_staged_without_predictable_paths() {
    let compiled = compile_ai_rule_plugin(AI_RULES_RLS).unwrap();

    // --- default: sealed memfd, no fd or mapping leak over many hot reloads -------------
    let rules = AiRulesPlugin::bundled().unwrap();
    assert_eq!(rules.backing(), ImageBacking::Memfd);
    assert_eq!(
        rules.classify("giá bao nhiêu").unwrap().intent,
        IntentCode::AskingPrice
    );
    let fds_before = open_fds();
    for _ in 0..200 {
        let p = compiled.load().unwrap();
        assert_eq!(p.backing(), ImageBacking::Memfd);
        assert!(p
            .classify_intent(b"gia bao nhieu")
            .unwrap()
            .ok_bits()
            .is_ok());
    }
    assert_eq!(
        open_fds(),
        fds_before,
        "memfd descriptors must be closed after dlopen"
    );
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
    let memfd_maps = maps
        .lines()
        .filter(|l| l.contains("/memfd:rul-plugin"))
        .count();
    assert!(memfd_maps > 0, "bundled image must be memfd-backed");
    assert!(
        !maps
            .lines()
            .any(|l| l.contains("rul-plugin-") && l.contains(".so")),
        "no file-backed plugin image may be mapped"
    );
    drop(rules);
    let maps = std::fs::read_to_string("/proc/self/maps").unwrap();
    assert!(
        !maps.contains("/memfd:rul-plugin"),
        "dropping the last plugin must unmap its image"
    );

    // --- tenant isolation: several different images loaded at once, created and dropped in
    // an interleaved order so memfd numbers would be reused, must each answer with their own
    // code. (Regression: closing the memfd right after dlopen let glibc match the next
    // `/proc/self/fd/N` by name and return the previously loaded image.)
    let ctx = PolicyContext::v3_default(IntentCode::ProductInquiry, 0.95);
    let reply = "Bên em có hàng zqxtenant giá tốt, mẫu mới về đủ size ạ";
    let mut alive = Vec::new();
    for round in 0..40 {
        let tenant = round % 2 == 0;
        let p = if tenant {
            AiRulesPlugin::with_forbidden_words(&["zqxtenant"]).unwrap()
        } else {
            AiRulesPlugin::bundled().unwrap()
        };
        alive.push((tenant, p));
        if round % 3 == 0 {
            alive.remove(0);
        }
        for (tenant, p) in &alive {
            let mask = p.decide(reply, &ctx).unwrap().forbidden_mask;
            assert_eq!(
                mask != 0,
                *tenant,
                "round {round}: plugin answered with another image"
            );
        }
    }
    drop(alive);

    // --- fallback: Alice's repro. Symlinks under the old predictable names, a dangling one
    // and a regular file are planted in the base directory; none may be touched.
    let base = fresh_dir("fallback");
    let victim = base.join("victim.txt");
    std::fs::write(&victim, b"victim data").unwrap();
    for seq in 0..2_000 {
        symlink(
            &victim,
            base.join(format!("rul-plugin-{}-{seq}.so", std::process::id())),
        )
        .unwrap();
    }
    symlink(base.join("nowhere"), base.join("rul-plugin-dangling.so")).unwrap();
    let planted = entries(&base);

    for _ in 0..50 {
        let p = compiled.load_from_private_dir(&base).unwrap();
        assert_eq!(p.backing(), ImageBacking::PrivateDir);
        assert!(p
            .classify_intent(b"gia bao nhieu")
            .unwrap()
            .ok_bits()
            .is_ok());
        // dlopen'ed and already unlinked: nothing new in the base directory.
        assert_eq!(entries(&base), planted);
    }
    assert_eq!(
        std::fs::read(&victim).unwrap(),
        b"victim data",
        "victim overwritten"
    );
    assert!(
        !base.join("nowhere").exists(),
        "dangling symlink target created"
    );
    assert_eq!(entries(&base), planted, "fallback left files behind");

    // A base directory the host cannot write to is a load error, not a crash.
    let missing = base.join("does-not-exist");
    assert!(compiled.load_from_private_dir(&missing).is_err());

    std::fs::remove_dir_all(&base).unwrap();
}
