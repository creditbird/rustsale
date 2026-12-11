//! RS-V4 PERF-1 (#221), v3 side: the four measured operations of `rustsale-core` called in-process
//! on the dataset of `scripts/v4/perf/gen_dataset.py`. Not product code; the test is `#[ignore]`.
//!
//!   python3 scripts/v4/perf/gen_dataset.py /tmp/perf1.db
//!   PERF1_DB=/tmp/perf1.db cargo test -p rustsale-core --test perf1_v3 --release -- --ignored --nocapture
//!
//! Env: `PERF1_DB` (required), `PERF1_N` (calls per op, default 300), `PERF1_ENFORCE=1` (fail when a
//! p99 is 50 ms or more). The dataset is copied to a temp dir first, so the input stays untouched.
//! Prints one JSON line starting with `PERF1_V3 `.
//!
//! Which v3 call is which measure:
//! * list   - `ConversationRepository::list_inbox` (the whole inbox, v3 has no cursor);
//! * open   - `get_conversation_timeline(id, None, 50)`, ids: the middle one and the 10 hot ones;
//! * search - `get_outreach_leads_page_internal` with `search` set (the only server-side lead search
//!            in v3; whatsapp channel = no zalo gate), first page of 50;
//! * save   - `update_lead_internal` on existing ids (one write transaction);
//! * cold   - `init_db` (open + migrate + schema check) then the first list, on a fresh copy.

use rustsale_core::commands::{get_outreach_leads_page_internal, update_lead_internal, OutreachLeadQuery};
use rustsale_core::conversation::repository::ConversationRepository;
use rustsale_core::db::{init_db, open_db_connection};
use serde_json::{json, Value};
use std::time::Instant;

type Res<T> = Result<T, Box<dyn std::error::Error>>;

fn ms(since: Instant) -> f64 {
    since.elapsed().as_secs_f64() * 1000.0
}

fn pct(xs: &mut [f64], p: f64) -> f64 {
    xs.sort_by(|a, b| a.total_cmp(b));
    let idx = (p / 100.0 * (xs.len().saturating_sub(1)) as f64).round() as usize;
    xs.get(idx.min(xs.len().saturating_sub(1))).copied().unwrap_or(0.0)
}

fn stats(mut xs: Vec<f64>) -> Value {
    let p50 = pct(&mut xs, 50.0);
    let p99 = pct(&mut xs, 99.0);
    json!({"p50": (p50 * 100.0).round() / 100.0, "p99": (p99 * 100.0).round() / 100.0, "n": xs.len()})
}

fn copy_db(src: &str, tag: &str) -> Res<std::path::PathBuf> {
    let dir = std::env::temp_dir().join(format!("perf1-v3-{tag}-{}", std::process::id()));
    std::fs::create_dir_all(&dir)?;
    let dst = dir.join("p.db");
    std::fs::copy(src, &dst)?;
    Ok(dst)
}

#[test]
#[ignore = "performance harness: needs PERF1_DB, see the module docs"]
fn perf1_v3() -> Res<()> {
    let src = std::env::var("PERF1_DB")?;
    let n: usize = std::env::var("PERF1_N").ok().and_then(|v| v.parse().ok()).unwrap_or(300);
    let manifest: Value = serde_json::from_str(&std::fs::read_to_string(format!("{src}.manifest.json"))?)?;
    let get_i = |v: &Value| v.as_i64().unwrap_or(1);
    let mid = get_i(&manifest["mid_conversation_id"]);
    let hot: Vec<i64> = manifest["hot_conversation_ids"].as_array().map(|a| a.iter().map(get_i).collect()).unwrap_or_default();
    let terms: Vec<String> = manifest["search_terms"]
        .as_array()
        .map(|a| a.iter().filter_map(|t| t["term"].as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    let save_ids: Vec<i64> = manifest["save_lead_ids"].as_array().map(|a| a.iter().map(get_i).collect()).unwrap_or_default();

    // First open migrates the legacy file (not part of the p99); then the migrated copy is the baseline.
    let first = copy_db(&src, "first")?;
    let t0 = Instant::now();
    drop(init_db(first.to_str().ok_or("path")?)?);
    let first_init = ms(t0);

    // Cold start: init_db + first list, repeated on the already-migrated file.
    let mut cold = Vec::new();
    for _ in 0..10 {
        let t = Instant::now();
        let conn = init_db(first.to_str().ok_or("path")?)?;
        let repo = ConversationRepository::new(first.to_string_lossy().into_owned());
        let _ = repo.list_inbox()?;
        drop(conn);
        cold.push(ms(t));
    }

    let path = first.to_string_lossy().into_owned();
    let repo = ConversationRepository::new(path.clone());
    let conn = open_db_connection(&path)?;

    let mut list = Vec::new();
    let mut inbox_len = 0;
    for _ in 0..n.min(50) {
        let t = Instant::now();
        inbox_len = repo.list_inbox()?.len();
        list.push(ms(t));
    }

    let mut ids = vec![mid];
    ids.extend(hot);
    let mut open = Vec::new();
    for i in 0..n {
        let id = ids.get(i % ids.len()).copied().unwrap_or(mid);
        let t = Instant::now();
        let _ = repo.get_conversation_timeline(id, None, 50)?;
        open.push(ms(t));
    }

    let mut search = Vec::new();
    for i in 0..n {
        let term = terms.get(i % terms.len().max(1)).cloned();
        let q = OutreachLeadQuery {
            category_id: None,
            segmentation: "all".into(),
            filter_template_id: None,
            channel: "whatsapp".into(),
            search: term,
            filter_verified_zalo: false,
            filter_unreached: false,
            filter_mobile_only: false,
        };
        let t = Instant::now();
        let _ = get_outreach_leads_page_internal(&conn, &q, None, 50)?;
        search.push(ms(t));
    }

    let mut save = Vec::new();
    for i in 0..n {
        let id = save_ids.get(i % save_ids.len().max(1)).copied().unwrap_or(1) as i32;
        let t = Instant::now();
        update_lead_internal(
            &conn,
            id,
            format!("Khách {i}"),
            "Công ty X".into(),
            "Contacted".into(),
            1.0 + i as f64,
            "Lan".into(),
            format!("x{i}@example.vn"),
            format!("0900{i:06}"),
            None,
            None,
        )?;
        save.push(ms(t));
    }

    let report = json!({
        "side": "v3 in-process",
        "dataset": {"conversations": manifest["conversations"], "leads": manifest["leads"], "messages": manifest["messages"]},
        "inbox_items": inbox_len,
        "first_init_ms": (first_init * 10.0).round() / 10.0,
        "cold_ms": stats(cold),
        "ops": {"list": stats(list), "open": stats(open), "search": stats(search), "save": stats(save)},
    });
    println!("PERF1_V3 {report}");

    if std::env::var("PERF1_ENFORCE").as_deref() == Ok("1") {
        for (name, v) in report["ops"].as_object().into_iter().flatten() {
            let p99 = v["p99"].as_f64().unwrap_or(f64::MAX);
            assert!(p99 < 50.0, "{name}: p99 {p99} ms >= 50 ms");
        }
    }
    Ok(())
}
