//! `rustsale-engine --data-dir <absolute path>`: NDJSON over stdin/stdout (see the crate docs).
//!
//! Exit codes: 0 stdin closed, 64 bad arguments, 74 I/O failure, 75 another engine holds `engine.lock`,
//! 78 the data dir is not usable.

#![forbid(unsafe_code)]

use rustsale_engine::cli;
use rustsale_engine::core_host::CoreHost;
use rustsale_engine::data_harden;
use rustsale_engine::lock::{EngineLock, LockError};
use rustsale_engine::{exit, serve_with_on_start, whatsapp_ops, Config, Registry};
use std::io::{self, BufReader, BufWriter};
use std::process::ExitCode;
use std::sync::Arc;

fn run() -> u8 {
    rustsale_core::install_rustls_crypto_provider();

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

    // The runner has already created `logs/`, `logs/app.log` and `storage.json` with the default modes,
    // and `CoreHost` starts the core lazily: tighten the data folder before the first op runs.
    match data_harden::harden_data_dir(&args.data_dir) {
        Ok(problems) => {
            for problem in problems {
                eprintln!("rustsale-engine: could not make private: {problem}");
            }
        }
        Err(e) => {
            eprintln!("rustsale-engine: cannot make the data dir private: {e}");
            return exit::CONFIG;
        }
    }

    let mut registry = Registry::with_builtin();

    // One runtime and one core for WhatsApp ops + background WhatsAppSupervisor.
    let core_host = match CoreHost::new(args.data_dir.clone()) {
        Ok(host) => host,
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            return exit::CONFIG;
        }
    };
    let whatsapp = match whatsapp_ops::register(&mut registry, core_host.provider(), &args.data_dir)
    {
        Ok(handle) => handle,
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            return exit::CONFIG;
        }
    };

    let input = BufReader::with_capacity(64 * 1024, io::stdin());
    let output = BufWriter::with_capacity(64 * 1024, io::stdout());
    let startup_core = Arc::clone(&core_host);
    let result = serve_with_on_start(
        &registry,
        args.data_dir,
        &Config::default(),
        input,
        output,
        move |ctx| {
            startup_core.attach_events(ctx.events.clone());
            startup_core.start_background();
        },
    );
    whatsapp.shutdown();
    core_host.shutdown();

    match result {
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
