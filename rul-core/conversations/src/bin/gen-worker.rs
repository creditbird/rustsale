//! Renders the stdio worker module (RS-V4 #157) and writes `rul-core/src/rustsale_worker.rls`.
//!
//! Usage (from the repository root): `cargo run -p rustsale-rul-conversations --bin gen-worker
//! [OUT]`; `OUT` defaults to [`worker::RLS_PATH`].

use rustsale_rul_conversations::worker;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let out = std::env::args()
        .nth(1)
        .unwrap_or_else(|| worker::RLS_PATH.to_owned());
    let text = worker::module()?.render()?;
    if let Some(dir) = std::path::Path::new(&out).parent() {
        if !dir.as_os_str().is_empty() {
            std::fs::create_dir_all(dir)?;
        }
    }
    std::fs::write(&out, &text)?;
    println!("wrote {out} ({} bytes)", text.len());
    Ok(())
}
