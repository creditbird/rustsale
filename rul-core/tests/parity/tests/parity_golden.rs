use rsv4_parity_fixtures::{
    build_manifest, default_fixtures_dir, generate_all_fixtures, verify_fixtures, write_fixtures,
    MIN_FIXTURE_CASES,
};
use std::collections::BTreeSet;
use tempfile::TempDir;

#[test]
fn fixture_count_meets_minimum_and_covers_all_suites() {
    let fixtures = generate_all_fixtures().expect("generate_all_fixtures should succeed");
    assert!(
        fixtures.len() >= MIN_FIXTURE_CASES,
        "expected at least {MIN_FIXTURE_CASES} golden fixtures, got {}",
        fixtures.len()
    );

    let manifest = build_manifest(&fixtures);
    assert_eq!(manifest.total_fixtures, fixtures.len());
    assert!(
        manifest
            .suite_counts
            .get("channel_filter")
            .copied()
            .unwrap_or(0)
            >= 15,
        "expected rich channel_filter coverage"
    );
    assert!(
        manifest
            .suite_counts
            .get("message_normalization")
            .copied()
            .unwrap_or(0)
            >= 15,
        "expected rich message_normalization coverage"
    );
    assert!(
        manifest
            .suite_counts
            .get("crm_contacts")
            .copied()
            .unwrap_or(0)
            >= 15,
        "expected rich crm_contacts coverage"
    );

    let unique_ids: BTreeSet<&str> = fixtures.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(
        unique_ids.len(),
        fixtures.len(),
        "fixture IDs must be unique"
    );
}

#[test]
fn generation_is_deterministic_across_repeated_runs() {
    let first = generate_all_fixtures().expect("first fixture run should succeed");
    let second = generate_all_fixtures().expect("second fixture run should succeed");
    assert_eq!(
        first, second,
        "golden fixture generation must be byte-for-byte deterministic"
    );
}

#[test]
fn write_and_verify_roundtrip_in_temp_dir() {
    let tmp = TempDir::new().expect("tempdir creation should succeed");
    let manifest = write_fixtures(tmp.path()).expect("write_fixtures should succeed");
    let verified = verify_fixtures(tmp.path()).expect("verify_fixtures should succeed");
    assert_eq!(verified, manifest.total_fixtures);
    assert!(verified >= MIN_FIXTURE_CASES);
}

#[test]
fn committed_fixtures_match_live_rustsale_core() {
    let dir = default_fixtures_dir();
    let verified = verify_fixtures(&dir).expect(
        "committed JSON fixtures in rul-core/tests/fixtures/ must match crates/rustsale-core; \
         run `cargo run -p rsv4-parity-fixtures` to regenerate",
    );
    assert!(
        verified >= MIN_FIXTURE_CASES,
        "expected at least {MIN_FIXTURE_CASES} committed golden fixtures, verified {verified}"
    );
}
