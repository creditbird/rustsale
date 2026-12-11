//! The committed `rul-core/src/conversations.rls` must equal the generator output.

use rustsale_rul_conversations::{ops, RLS_PATH};
use std::path::PathBuf;

fn repo_root() -> PathBuf {
    // CARGO_MANIFEST_DIR = <root>/rul-core/conversations
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

#[test]
fn committed_rls_matches_generator() -> Result<(), Box<dyn std::error::Error>> {
    let rendered = ops::module()?.render()?;
    let committed = std::fs::read_to_string(repo_root().join(RLS_PATH))?;
    assert!(
        committed == rendered,
        "{RLS_PATH} is stale: run `cargo run -p rustsale-rul-conversations --bin gen-conversations`"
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
    let committed = std::fs::read_to_string(repo_root().join(db::RLS_PATH))?;
    assert!(
        committed == rendered,
        "{} is stale: run `cargo run -p rustsale-rul-conversations --bin gen-db`",
        db::RLS_PATH
    );
    assert!(
        rendered.contains("cap FFI"),
        "db module must declare `cap FFI`"
    );
    Ok(())
}

#[test]
fn committed_worker_rls_matches_generator() -> Result<(), Box<dyn std::error::Error>> {
    use rustsale_rul_conversations::worker;
    let rendered = worker::module()?.render()?;
    let committed = std::fs::read_to_string(repo_root().join(worker::RLS_PATH))?;
    assert!(
        committed == rendered,
        "{} is stale: run `cargo run -p rustsale-rul-conversations --bin gen-worker`",
        worker::RLS_PATH
    );
    assert!(
        rendered.contains("cap STDIO|DIVERGE|FFI"),
        "worker module must declare `cap STDIO|DIVERGE|FFI`"
    );
    Ok(())
}
