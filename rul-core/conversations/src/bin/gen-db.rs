//! Renders the `db` module (`cap FFI`) and writes `rul-core/src/db.rls`.
//!
//! Usage (from the repository root): `cargo run -p rustsale-rul-conversations --bin gen-db
//! [OUT]`; `OUT` defaults to [`db::RLS_PATH`].

use rustsale_rul_conversations::db;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out = std::env::args()
        .nth(1)
        .unwrap_or_else(|| db::RLS_PATH.to_owned());
    let text = db::module()?.render()?;
    if let Some(dir) = std::path::Path::new(&out).parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)?;
        }
    }
    std::fs::write(&out, &text)?;
    println!("wrote {out} ({} bytes)", text.len());
    Ok(())
}
