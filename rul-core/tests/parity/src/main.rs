use rsv4_parity_fixtures::{default_fixtures_dir, verify_fixtures, write_fixtures, FixtureError};
use std::path::PathBuf;
use std::process::ExitCode;

fn run() -> Result<(), FixtureError> {
    let mut args = std::env::args().skip(1);
    let mut check_only = false;
    let mut out_dir: Option<PathBuf> = None;
    let mut dump_ddl: Option<PathBuf> = None;
    let mut check_rul = false;

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--check" => check_only = true,
            "--check-rul" => check_rul = true,
            "--out" => {
                let value = args.next().ok_or_else(|| {
                    FixtureError::Core("missing path argument after --out".to_string())
                })?;
                out_dir = Some(PathBuf::from(value));
            }
            "--dump-ddl" => {
                let value = args.next().ok_or_else(|| {
                    FixtureError::Core("missing path argument after --dump-ddl".to_string())
                })?;
                dump_ddl = Some(PathBuf::from(value));
            }
            "--help" | "-h" => {
                println!(
                    "Usage: rsv4-parity-fixtures [--check] [--out <fixtures_dir>]\n\
                     \n\
                     Generates (or verifies with --check) golden parity JSON fixtures from\n\
                     crates/rustsale-core into rul-core/tests/fixtures/.\n\
                     \n\
                     --check-rul        replays crm_contacts + db_schema_01/02/03 on the Rul db module and\n\
                     compares each answer with the committed fixture (prints passed/total)\n\
                     --dump-ddl <file>  runs the legacy init_db on a temp database and writes its\n\
                     schema (statements separated by `-- @@` lines) for the Rul db module."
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

    if let Some(path) = dump_ddl {
        let count = rsv4_parity_fixtures::db_schema::dump_ddl(&path)?;
        println!("Wrote {count} schema statements to {}", path.display());
        return Ok(());
    }

    let target_dir = out_dir.unwrap_or_else(default_fixtures_dir);
    if check_rul {
        let results = rsv4_parity_fixtures::verify_on_rul(&target_dir)?;
        let passed = results.iter().filter(|r| r.failure.is_none()).count();
        for r in &results {
            match &r.failure {
                None => println!("PASS {}", r.id),
                Some(why) => println!("FAIL {}: {why}", r.id),
            }
        }
        println!(
            "parity on Rul (crm_contacts 18 + db_schema 01/02/03): {passed}/{} passed",
            results.len()
        );
        if passed != results.len() {
            return Err(FixtureError::Core("Rul parity failed".to_string()));
        }
        return Ok(());
    }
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
