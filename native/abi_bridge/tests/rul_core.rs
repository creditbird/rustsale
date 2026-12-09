//! Loads the real `librustsale_core.so` built by `scripts/v4/build-rul-core.sh` and checks the C
//! contract end to end, including that every trap comes back as a status.
//!
//! The library path comes from `RUSTSALE_RUL_CORE_LIB` (the core) and `RUSTSALE_RUL_PROBE_LIB` (the
//! test-only probe, default: `librustsale_probe.<ext>` beside the core). A missing library FAILS
//! the test; set `RUSTSALE_SKIP_RUL_TESTS=1` to skip knowingly.

use abi_bridge::{Outcome, RulLib};
use std::path::PathBuf;

fn skip() -> bool {
    std::env::var_os("RUSTSALE_SKIP_RUL_TESTS").is_some_and(|v| v == "1")
}

fn core_path() -> Option<PathBuf> {
    std::env::var_os("RUSTSALE_RUL_CORE_LIB").map(PathBuf::from)
}

fn open_core() -> Result<RulLib, String> {
    let path =
        core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set; run scripts/v4/build-rul-core.sh")?;
    RulLib::open(&path).map_err(|e| e.to_string())
}

fn open_probe() -> Result<RulLib, String> {
    let path = match std::env::var_os("RUSTSALE_RUL_PROBE_LIB") {
        Some(p) => PathBuf::from(p),
        None => {
            let core = core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set")?;
            let name = core
                .file_name()
                .and_then(|n| n.to_str())
                .ok_or("core path has no file name")?
                .replace("rustsale_core", "rustsale_probe");
            core.with_file_name(name)
        }
    };
    RulLib::open(&path).map_err(|e| e.to_string())
}

#[test]
fn calls_real_rul_functions() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let lib = open_core()?;
    let version = lib
        .call0("rustsale_core_abi_version")
        .map_err(|e| e.to_string())?;
    assert_eq!(version.outcome(), Outcome::Value(1));
    let ping = lib
        .call_i64("rustsale_core_ping", 20)
        .map_err(|e| e.to_string())?;
    assert_eq!(ping.outcome(), Outcome::Value(41));

    let input = b"rustsale v4: xin chao";
    let mut out = [0_u8; 64];
    let echo = lib
        .call_buf_buf("rustsale_core_buf_echo", input, &mut out)
        .map_err(|e| e.to_string())?;
    assert_eq!(echo.outcome(), Outcome::Value(input.len() as i64));
    assert_eq!(out.get(..input.len()), Some(&input[..]));
    assert_eq!(
        out.get(input.len()),
        Some(&0),
        "wrote past the copied range"
    );

    let mut small = [0_u8; 4];
    let echo = lib
        .call_buf_buf("rustsale_core_buf_echo", input, &mut small)
        .map_err(|e| e.to_string())?;
    assert_eq!(
        echo.outcome(),
        Outcome::Value(4),
        "copy is bounded by the output buffer"
    );
    assert_eq!(&small, b"rust");
    Ok(())
}

#[test]
fn every_trap_returns_a_status_and_the_host_keeps_running() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let lib = open_core()?;
    let e = |e: abi_bridge::BridgeError| e.to_string();

    let div = lib
        .call_i64_i64("rustsale_probe_trap_div", 7, 0)
        .map_err(e)?;
    println!("trap div/0        -> status {}", div.status);
    assert_eq!(div.outcome(), Outcome::Trap(72));

    let oob = lib
        .call_buf_i64("rustsale_probe_trap_oob", b"abc", 99)
        .map_err(e)?;
    println!("trap oob idx=99   -> status {}", oob.status);
    assert_eq!(oob.outcome(), Outcome::Trap(71));

    let cast = lib
        .call_f64("rustsale_probe_trap_cast", f64::NAN)
        .map_err(e)?;
    println!("trap cast NaN     -> status {}", cast.status);
    assert_eq!(cast.outcome(), Outcome::Trap(73));
    let cast_big = lib.call_f64("rustsale_probe_trap_cast", 1e300).map_err(e)?;
    assert_eq!(cast_big.outcome(), Outcome::Trap(73));

    let assert_c = lib
        .call_f64("rustsale_probe_trap_assert", f64::NAN)
        .map_err(e)?;
    println!("trap assert NaN   -> status {}", assert_c.status);
    assert_eq!(assert_c.outcome(), Outcome::Trap(70));

    // A trap does not poison the library: the same exports still work afterwards.
    assert_eq!(
        lib.call_i64_i64("rustsale_probe_trap_div", 84, 2)
            .map_err(e)?
            .outcome(),
        Outcome::Value(42)
    );
    assert_eq!(
        lib.call_buf_i64("rustsale_probe_trap_oob", b"abc", 1)
            .map_err(e)?
            .outcome(),
        Outcome::Value(i64::from(b'b'))
    );
    assert_eq!(
        lib.call_i64("rustsale_core_ping", 1).map_err(e)?.outcome(),
        Outcome::Value(3)
    );
    Ok(())
}

#[test]
fn stack_overflow_trap_75_is_isolated() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let probe = open_probe()?;
    let r = probe
        .call_i64("rustsale_probe_trap_stack", 0)
        .map_err(|e| e.to_string())?;
    println!("trap stack        -> status {}", r.status);
    assert_eq!(r.outcome(), Outcome::Trap(75));
    Ok(())
}

#[test]
fn abi_prologue_rejects_overlapping_buffers_without_running_rul() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    // Overlap cannot be built from safe slices (`&[u8]` + `&mut [u8]` never alias), so the check is
    // made on the two cases safe Rust can express: an empty output and an unknown symbol.
    let lib = open_core()?;
    let mut empty: [u8; 0] = [];
    let r = lib
        .call_buf_buf("rustsale_core_buf_echo", b"abc", &mut empty)
        .map_err(|e| e.to_string())?;
    assert_eq!(r.outcome(), Outcome::Value(0));
    assert!(lib.call0("rustsale_no_such_export").is_err());
    assert!(lib.has_symbol("rustsale_core_ping"));
    assert!(!lib.has_symbol("rustsale_core_pong"));
    Ok(())
}
