//! The generated data-segment block in `rul-core/src/ai_rules.rls` must equal what
//! `tables.rs` renders, and every intent keyword's folded form must be its v3 `unaccented`
//! spelling (that equivalence lets the plugin search only the folded text).
//!
//! Regenerate after editing `tables.rs`:
//! `RSV4_REGEN_AI_RULES=1 cargo test -p rustsale-rul-harness --test tables_sync`

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::path::PathBuf;

use rustsale_rul_harness::normalize::remove_vietnamese_accents;
use rustsale_rul_harness::tables::{
    render_ai_rules, DEFAULT_FORBIDDEN_WORDS, INTENT_KEYWORDS, MAX_FORBIDDEN_WORDS,
};
use rustsale_rul_harness::AI_RULES_RLS;

fn rls_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../src/ai_rules.rls")
}

#[test]
fn committed_data_segments_match_tables() {
    let rendered = render_ai_rules(AI_RULES_RLS, DEFAULT_FORBIDDEN_WORDS).expect("render");
    if std::env::var_os("RSV4_REGEN_AI_RULES").is_some() {
        std::fs::write(rls_path(), &rendered).expect("write ai_rules.rls");
        return;
    }
    assert!(
        rendered == AI_RULES_RLS,
        "ai_rules.rls data segments are stale; rerun with RSV4_REGEN_AI_RULES=1"
    );
}

#[test]
fn keyword_fold_matches_v3_unaccented_spelling() {
    for k in INTENT_KEYWORDS {
        let folded_here = remove_vietnamese_accents(&k.accented.to_lowercase());
        let folded_v3 =
            rustsale_core::ai::intent::remove_vietnamese_accents(&k.accented.to_lowercase());
        assert_eq!(
            folded_here, folded_v3,
            "fold port differs for {:?}",
            k.accented
        );
        assert_eq!(folded_here, k.unaccented, "keyword {:?}", k.accented);
        assert!(!k.unaccented.is_empty() && k.unaccented.len() <= 255);
    }
}

#[test]
fn fold_port_matches_v3_on_every_vietnamese_letter() {
    let alphabet = "aàáảãạăằắẳẵặâầấẩẫậbcdđeèéẻẽẹêềếểễệghiìíỉĩịklmnoòóỏõọôồốổỗộơờớởỡợpqrstuùúủũụưừứửữựvxyỳýỷỹỵ ĐÂÊÔƠƯ 0-9 .,!?";
    assert_eq!(
        remove_vietnamese_accents(alphabet),
        rustsale_core::ai::intent::remove_vietnamese_accents(alphabet)
    );
}

#[test]
fn forbidden_word_limit_is_enforced() {
    let words: Vec<String> = (0..=MAX_FORBIDDEN_WORDS).map(|i| format!("w{i}")).collect();
    assert!(render_ai_rules(AI_RULES_RLS, &words).is_err());
    assert!(render_ai_rules(AI_RULES_RLS, &words[..MAX_FORBIDDEN_WORDS]).is_ok());
    assert!(render_ai_rules(AI_RULES_RLS, &[""]).is_err());
}
