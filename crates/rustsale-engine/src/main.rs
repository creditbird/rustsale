//! `rustsale-engine --data-dir <absolute path>`: NDJSON over stdin/stdout (see the crate docs).
//!
//! Exit codes: 0 stdin closed, 64 bad arguments, 74 I/O failure, 75 another engine holds `engine.lock`,
//! 78 the data dir is not usable.

#![forbid(unsafe_code)]

use rustsale_engine::cli;
use rustsale_engine::lock::{EngineLock, LockError};
use rustsale_engine::{exit, serve, Config, Registry};
use std::io::{self, BufReader, BufWriter};
use std::process::ExitCode;

fn run() -> u8 {
    let args = match cli::parse(
        std::env::args_os().skip(1),
        std::env::var_os("RUSTSALE_DATA_DIR"),
    ) {
        Ok(args) => args,
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            return exit::USAGE;
        }
    };
    if !args.data_dir.is_dir() {
        eprintln!(
            "rustsale-engine: data dir {} is not a directory",
            args.data_dir.display()
        );
        return exit::CONFIG;
    }
    let _lock = match EngineLock::acquire(&args.data_dir) {
        Ok(lock) => lock,
        Err(LockError::Busy) => {
            eprintln!("rustsale-engine: another engine holds engine.lock in this data dir");
            return exit::LOCK_BUSY;
        }
        Err(LockError::Io(e)) => {
            eprintln!("rustsale-engine: cannot take engine.lock: {e}");
            return exit::IO;
        }
    };

    let registry = Registry::with_builtin();
    let input = BufReader::with_capacity(64 * 1024, io::stdin());
    let output = BufWriter::with_capacity(64 * 1024, io::stdout());
    match serve(&registry, args.data_dir, &Config::default(), input, output) {
        Ok(()) => exit::OK,
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            exit::IO
        }
    }
}

fn main() -> ExitCode {
    ExitCode::from(run())
}
