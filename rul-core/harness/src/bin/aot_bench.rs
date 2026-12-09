//! Release-mode benchmark for RS-V4 #134: hot compile (assemble / verify / codegen), load
//! (write + dlopen + unlink) and per-call latency of the AI rule plugin.
//!
//! `cargo run --release -p rustsale-rul-harness --bin aot_bench [runs]`

use std::process::ExitCode;
use std::time::Instant;

use rustsale_rul_harness::ai_rules::{AiRulesPlugin, IntentCode, PolicyContext};
use rustsale_rul_harness::plugin::{compile_ai_rule_plugin, PluginError};
use rustsale_rul_harness::stats::Percentiles;
use rustsale_rul_harness::AI_RULES_RLS;

fn ns(start: Instant) -> u64 {
    u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX)
}

fn line(label: &str, samples: &[u64]) {
    match Percentiles::of(samples) {
        Some(p) => println!("{label:<34} {p}"),
        None => println!("{label:<34} (no samples)"),
    }
}

fn run(runs: usize) -> Result<bool, PluginError> {
    let dir = std::env::temp_dir();
    let (mut asm, mut ver, mut cg, mut aot, mut e2e, mut load) = (
        Vec::new(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
        Vec::new(),
    );
    let mut image_len = 0;
    for _ in 0..runs {
        let compiled = compile_ai_rule_plugin(AI_RULES_RLS)?;
        let t = compiled.timing();
        image_len = compiled.image_len();
        asm.push(t.assemble_ns);
        ver.push(t.verify_ns);
        cg.push(t.codegen_ns);
        aot.push(t.aot_ns);
        e2e.push(t.end_to_end_ns);
        let start = Instant::now();
        let loaded = compiled.load(&dir)?;
        load.push(ns(start));
        drop(loaded);
    }
    let rules = AiRulesPlugin::bundled(&dir)?;
    let messages = [
        "Shop ơi giá bao nhiêu vậy?",
        "ok cảm ơn shop nhiều nhé",
        "hàng lỗi rồi",
    ];
    let ctx = PolicyContext::v3_default(IntentCode::AskingPrice, 0.95);
    let (mut classify, mut decide) = (Vec::new(), Vec::new());
    for i in 0..runs * 10 {
        let m = messages
            .get(i % messages.len())
            .copied()
            .unwrap_or_default();
        let start = Instant::now();
        rules.classify(m)?;
        classify.push(ns(start));
        let start = Instant::now();
        rules.decide("Dạ shop xin gửi báo giá 250k ạ", &ctx)?;
        decide.push(ns(start));
    }

    println!("ai_rules.rls image: {image_len} bytes, runs={runs}");
    line("assemble (.rls -> RulProgram)", &asm);
    line("verify", &ver);
    line("codegen", &cg);
    line("AOT = verify + codegen", &aot);
    line("end-to-end (.rls -> ELF)", &e2e);
    line("load (write + dlopen + unlink)", &load);
    line("classify call (host norm + ABI)", &classify);
    line("decide call (host norm + ABI)", &decide);
    let within = Percentiles::of(&aot).is_some_and(|p| p.p50 < 1_000_000 && p.p99 < 1_000_000);
    println!(
        "AOT p50/p99 < 1 ms: {}",
        if within { "PASS" } else { "FAIL" }
    );
    Ok(within)
}

fn main() -> ExitCode {
    let runs = std::env::args()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(1_000_usize);
    match run(runs) {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("aot_bench: {e}");
            ExitCode::FAILURE
        }
    }
}
