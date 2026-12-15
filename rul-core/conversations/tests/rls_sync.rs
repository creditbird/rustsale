//! The committed `rul-core/src/conversations.rul` must equal the generator output.

use rustsale_rul_conversations::ops;
use std::path::PathBuf;

const CONVERSATIONS_RUL_PATH: &str = "rul-core/src/conversations.rul";
const DB_RUL_PATH: &str = "rul-core/src/db.rul";

fn repo_root() -> PathBuf {
    // CARGO_MANIFEST_DIR = <root>/rul-core/conversations
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn committed_rls_matches_generator() -> Result<(), Box<dyn std::error::Error>> {
    let rendered = ops::module()?.render()?;
    let committed = std::fs::read_to_string(repo_root().join(CONVERSATIONS_RUL_PATH))?;
    assert!(
        committed == rendered,
        "{CONVERSATIONS_RUL_PATH} is stale: run `cargo run -p rustsale-rul-conversations --bin gen-conversations -- {CONVERSATIONS_RUL_PATH}`"
    );
    Ok(())
}

#[test]
fn module_is_cap_none_and_links() -> Result<(), Box<dyn std::error::Error>> {
    let rendered = ops::module()?.render()?;
    assert!(
        rendered.contains("cap NONE"),
        "module must declare `cap NONE`"
    );
    let img = rustsale_rul_conversations::plugin::compile_linked(&rendered)?;
    assert!(!img.is_empty());
    Ok(())
}

#[test]
fn committed_db_rls_matches_generator() -> Result<(), Box<dyn std::error::Error>> {
    use rustsale_rul_conversations::db;
    let rendered = db::module()?.render()?;
    let committed = std::fs::read_to_string(repo_root().join(DB_RUL_PATH))?;
    assert!(
        committed == rendered,
        "{DB_RUL_PATH} is stale: run `cargo run -p rustsale-rul-conversations --bin gen-db -- {DB_RUL_PATH}`"
    );
    assert!(
        rendered.contains("cap FFI"),
        "db module must declare `cap FFI`"
    );
    Ok(())
}
