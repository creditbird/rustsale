use rsv4_parity_fixtures::{default_fixtures_dir, verify_fixtures, write_fixtures, FixtureError};
use std::path::PathBuf;
use std::process::ExitCode;

fn run() -> Result<(), FixtureError> {
    let mut args = std::env::args().skip(1);
    let mut check_only = false;
    let mut out_dir: Option<PathBuf> = None;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" => check_only = true,
            "--out" => {
                let value = args.next().ok_or_else(|| {
                    FixtureError::Core("missing path argument after --out".to_string())
                })?;
                out_dir = Some(PathBuf::from(value));
            }
            "--help" | "-h" => {
                println!(
                    "Usage: rsv4-parity-fixtures [--check] [--out <fixtures_dir>]\n\
                     \n\
                     Generates (or verifies with --check) golden parity JSON fixtures from\n\
                     crates/rustsale-core into rul-core/tests/fixtures/."
                );
                return Ok(());
            }
            unknown => {
                return Err(FixtureError::Core(format!(
                    "unknown argument '{unknown}'; pass --help for usage"
                )));
            }
        }
    }

    let target_dir = out_dir.unwrap_or_else(default_fixtures_dir);
    if check_only {
        let count = verify_fixtures(&target_dir)?;
        println!(
            "OK: verified {count} golden parity fixtures in {}",
            target_dir.display()
        );
    } else {
        let manifest = write_fixtures(&target_dir)?;
        println!(
            "Generated {} golden parity fixtures (+ manifest.json) in {}",
            manifest.total_fixtures,
            target_dir.display()
        );
        for (suite, count) in &manifest.suite_counts {
            println!("  - {suite}: {count}");
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("error: {error}");
            ExitCode::FAILURE
        }
    }
}
