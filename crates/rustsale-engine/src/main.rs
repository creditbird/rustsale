//! `rustsale-engine --data-dir <absolute path>`: NDJSON over stdin/stdout (see the crate docs).
//!
//! Exit codes: 0 stdin closed, 64 bad arguments, 74 I/O failure, 75 another engine holds `engine.lock`,
//! 78 the data dir or secret store is not usable.

#![forbid(unsafe_code)]

use rustsale_core::secret_store::{
    init_process_store, SecretError, SecretStore, SecretStoreConfig,
};
use rustsale_engine::cli;
use rustsale_engine::core_host::CoreHost;
use rustsale_engine::data_harden;
use rustsale_engine::license::LicenseService;
use rustsale_engine::lock::{EngineLock, LockError};
use rustsale_engine::media_spool;
use rustsale_engine::net1::{self, Net1Config};
use rustsale_engine::outbox_ops;
use rustsale_engine::{
    exit, scraper_ops, serve_with_on_start, util_smtp_xlsx, whatsapp_ops, zalo_ops, Config,
    Registry,
};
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

    let secret_argv = args.secret_store_argv();
    let secret_cfg = match SecretStoreConfig::resolve(
        &secret_argv,
        &|k| std::env::var(k).ok(),
        Some(args.data_dir.as_path()),
    ) {
        Ok(cfg) => cfg,
        Err(e @ (SecretError::UnknownBackend(_) | SecretError::MissingArgValue(_))) => {
            eprintln!("rustsale-engine: {e}");
            return exit::USAGE;
        }
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            return exit::CONFIG;
        }
    };
    let secret_store: Arc<dyn SecretStore> = match secret_cfg.build() {
        Ok(store) => Arc::from(store),
        Err(e) => {
            eprintln!("rustsale-engine: cannot initialize secret store: {e}");
            return exit::CONFIG;
        }
    };
    let _ = init_process_store(Arc::clone(&secret_store));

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

    let license_service = match LicenseService::from_process_env(secret_store) {
        Ok(svc) => Arc::new(svc),
        Err(e) => {
            eprintln!("rustsale-engine: cannot initialize license service: {e}");
            return exit::CONFIG;
        }
    };

    let mut registry = Registry::with_builtin();
    if let Err(e) = license_service.register_ops(&mut registry) {
        eprintln!("rustsale-engine: cannot register license ops: {e:?}");
        return exit::CONFIG;
    }
    if let Err(e) = net1::register_ops(&mut registry, Net1Config::production()) {
        eprintln!("rustsale-engine: {e}");
        return exit::CONFIG;
    }

    // One runtime and one core for every conversation module (outbox_ops, media_spool, whatsapp_ops, zalo_ops).
    let core_host = match CoreHost::new(args.data_dir.clone()) {
        Ok(host) => host,
        Err(e) => {
            eprintln!("rustsale-engine: {e}");
            return exit::CONFIG;
        }
    };
    if let Err(e) = outbox_ops::register(&mut registry, core_host.provider()) {
        eprintln!("rustsale-engine: cannot register outbox ops: {e:?}");
        return exit::CONFIG;
    }
    let scraper = match scraper_ops::register(&mut registry) {
        Ok(handle) => Arc::new(handle),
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
    if let Err(e) = util_smtp_xlsx::register(&mut registry, &args.data_dir) {
        eprintln!("rustsale-engine: cannot register util/smtp/xlsx ops: {e:?}");
        return exit::CONFIG;
    }
    if let Err(e) = zalo_ops::register(&mut registry, core_host.provider(), &args.data_dir) {
        eprintln!("rustsale-engine: cannot register zalo ops: {e:?}");
        return exit::CONFIG;
    }
    if let Err(e) = media_spool::register(&mut registry, core_host.provider(), &args.data_dir) {
        eprintln!("rustsale-engine: cannot register media spool ops: {e:?}");
        return exit::CONFIG;
    }

    let input = BufReader::with_capacity(64 * 1024, io::stdin());
    let output = BufWriter::with_capacity(64 * 1024, io::stdout());
    let startup_svc = Arc::clone(&license_service);
    let startup_core = Arc::clone(&core_host);
    let startup_scraper = Arc::clone(&scraper);
    let result = serve_with_on_start(
        &registry,
        args.data_dir,
        &Config::default(),
        input,
        output,
        move |ctx| {
            startup_svc.attach_events(ctx.events.clone());
            startup_core.attach_events(ctx.events.clone());
            startup_svc.start_background_tasks();
            startup_scraper.start(ctx);
            startup_core.start_background();
        },
    );
    whatsapp.shutdown();
    scraper.shutdown();
    core_host.shutdown();
    license_service.shutdown();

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
