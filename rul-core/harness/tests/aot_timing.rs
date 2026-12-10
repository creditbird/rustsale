//! Hot-compile budget: verify + AOT codegen of `ai_rules.rls` must stay under 1 ms at p50 and
//! p99 (rul is built with opt-level 3 even in dev profile, see the workspace Cargo.toml).
//! Official release-mode numbers: `cargo run --release -p rustsale-rul-harness --bin aot_bench`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use rustsale_rul_harness::plugin::compile_ai_rule_plugin;
use rustsale_rul_harness::stats::Percentiles;
use rustsale_rul_harness::tables::render_ai_rules;
use rustsale_rul_harness::AI_RULES_RLS;

const RUNS: usize = 300;
const BUDGET_NS: u64 = 1_000_000;

#[test]
fn ai_rules_aot_p50_p99_under_one_millisecond() {
    // Warm up allocator / caches once.
    compile_ai_rule_plugin(AI_RULES_RLS).unwrap();
    let mut aot = Vec::with_capacity(RUNS);
    let mut end_to_end = Vec::with_capacity(RUNS);
    for i in 0..RUNS {
        // Alternate the bundled source and a re-rendered tenant word list (real hot reload).
        let src = if i % 2 == 0 {
            AI_RULES_RLS.to_owned()
        } else {
            render_ai_rules(AI_RULES_RLS, &["hàng nhái", "fake", &format!("w{i}")]).unwrap()
        };
        let t = compile_ai_rule_plugin(&src).unwrap().timing();
        aot.push(t.aot_ns);
        end_to_end.push(t.end_to_end_ns);
    }
    let aot = Percentiles::of(&aot).unwrap();
    let e2e = Percentiles::of(&end_to_end).unwrap();
    println!("ai_rules AOT (verify+codegen): {aot}");
    println!("ai_rules end-to-end (.rls text -> ELF): {e2e}");
    assert!(aot.p50 < BUDGET_NS, "AOT p50 {aot}");
    assert!(aot.p99 < BUDGET_NS, "AOT p99 {aot}");
}
