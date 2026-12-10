//! Loads the real `librustsale_core.so` built by `scripts/v4/build-rul-core.sh` and checks the C
//! contract end to end, including that every trap 70..=76 comes back as a status.
//!
//! The library path comes from `RUSTSALE_RUL_CORE_LIB` (the core) and `RUSTSALE_RUL_PROBE_LIB` (the
//! test-only probe, default: `librustsale_probe.<ext>` beside the core). A missing library FAILS
//! the test; set `RUSTSALE_SKIP_RUL_TESTS=1` to skip knowingly.

use abi_bridge::plugin::stage;
use abi_bridge::{AiRulePlugin, BridgeError, CoreLib, Outcome, ProbeLib};
use std::path::PathBuf;

fn skip() -> bool {
    std::env::var_os("RUSTSALE_SKIP_RUL_TESTS").is_some_and(|v| v == "1")
}

fn core_path() -> Option<PathBuf> {
    std::env::var_os("RUSTSALE_RUL_CORE_LIB").map(PathBuf::from)
}

fn open_core() -> Result<CoreLib, String> {
    let path =
        core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set; run scripts/v4/build-rul-core.sh")?;
    CoreLib::open(&path).map_err(|e| e.to_string())
}

fn open_probe() -> Result<ProbeLib, String> {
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
    ProbeLib::open(&path).map_err(|e| e.to_string())
}

#[test]
fn calls_real_rul_functions() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let lib = open_core()?;
    assert_eq!(lib.abi_version().outcome(), Outcome::Value(1));
    assert_eq!(lib.ping(20).outcome(), Outcome::Value(41));

    let input = b"rustsale v4: xin chao";
    let mut out = [0_u8; 64];
    let echo = lib.buf_echo(input, &mut out).map_err(|e| e.to_string())?;
    assert_eq!(echo.outcome(), Outcome::Value(input.len() as i64));
    assert_eq!(out.get(..input.len()), Some(&input[..]));
    assert_eq!(
        out.get(input.len()),
        Some(&0),
        "wrote past the copied range"
    );

    let mut small = [0_u8; 4];
    let echo = lib.buf_echo(input, &mut small).map_err(|e| e.to_string())?;
    assert_eq!(
        echo.outcome(),
        Outcome::Value(4),
        "copy is bounded by the output buffer"
    );
    assert_eq!(&small, b"rust");

    // Empty output: nothing is written, the count is 0.
    let mut empty: [u8; 0] = [];
    let echo = lib
        .buf_echo(b"abc", &mut empty)
        .map_err(|e| e.to_string())?;
    assert_eq!(echo.outcome(), Outcome::Value(0));
    Ok(())
}

#[test]
fn probe_traps_70_to_73_return_a_status_and_the_host_keeps_running() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let probe = open_probe()?;
    let core = open_core()?;
    let e = |e: BridgeError| e.to_string();

    let div = probe.trap_div(7, 0);
    println!("trap div/0        -> status {}", div.status);
    assert_eq!(div.outcome(), Outcome::Trap(72));

    let oob = probe.trap_oob(b"abc", 99).map_err(e)?;
    println!("trap oob idx=99   -> status {}", oob.status);
    assert_eq!(oob.outcome(), Outcome::Trap(71));

    let cast = probe.trap_cast(f64::NAN);
    println!("trap cast NaN     -> status {}", cast.status);
    assert_eq!(cast.outcome(), Outcome::Trap(73));
    assert_eq!(probe.trap_cast(1e300).outcome(), Outcome::Trap(73));

    let assert_c = probe.trap_assert(f64::NAN);
    println!("trap assert NaN   -> status {}", assert_c.status);
    assert_eq!(assert_c.outcome(), Outcome::Trap(70));

    // A trap does not poison the library: the same exports still work afterwards.
    assert_eq!(probe.trap_div(84, 2).outcome(), Outcome::Value(42));
    assert_eq!(
        probe.trap_oob(b"abc", 1).map_err(e)?.outcome(),
        Outcome::Value(i64::from(b'b'))
    );
    assert_eq!(probe.trap_assert(1.5).as_f64().to_bits(), 1.5_f64.to_bits());
    assert_eq!(core.ping(1).outcome(), Outcome::Value(3));
    Ok(())
}

/// M3 (Alice, PR #137): the shipped core exports no trap probe, so `ProbeLib` cannot open it.
#[test]
fn the_shipped_core_has_no_probe_exports() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let core = core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set")?;
    match ProbeLib::open(&core) {
        Err(BridgeError::Symbol { name, .. }) => {
            assert!(name.starts_with("rustsale_probe_trap_"), "{name}");
        }
        other => return Err(format!("core lib must not open as a probe lib: {other:?}")),
    }
    let bytes = std::fs::read(&core).map_err(|e| e.to_string())?;
    let needle = b"rustsale_probe_";
    assert!(
        !bytes.windows(needle.len()).any(|w| w == needle),
        "a probe symbol name is still in the shipped core image"
    );
    Ok(())
}

#[test]
fn probe_traps_74_75_76_are_isolated() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let probe = open_probe()?;
    let core = open_core()?;

    let stack = probe.trap_stack(0);
    println!("trap stack        -> status {}", stack.status);
    assert_eq!(stack.outcome(), Outcome::Trap(75));

    // 76: table 0 has exactly one entry, so any other index (and a negative one) is out of bounds.
    assert!(matches!(
        probe.trap_indirect(0).outcome(),
        Outcome::Value(_)
    ));
    let ind = probe.trap_indirect(1);
    println!("trap indirect i=1 -> status {}", ind.status);
    assert_eq!(ind.outcome(), Outcome::Trap(76));
    assert_eq!(probe.trap_indirect(-1).outcome(), Outcome::Trap(76));

    // 74: the slot is 16 bytes; growing past it, or by a negative amount, traps.
    assert!(matches!(probe.trap_region(4).outcome(), Outcome::Value(_)));
    let region = probe.trap_region(17);
    println!("trap region n=17  -> status {}", region.status);
    assert_eq!(region.outcome(), Outcome::Trap(74));
    assert_eq!(probe.trap_region(-1).outcome(), Outcome::Trap(74));

    // Every trap was isolated: both libraries still answer.
    assert_eq!(core.ping(1).outcome(), Outcome::Value(3));
    assert!(matches!(probe.trap_region(0).outcome(), Outcome::Value(_)));
    Ok(())
}

#[test]
fn all_seven_trap_statuses_are_forced_from_real_exports() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let core = open_core()?;
    let probe = open_probe()?;
    let mut seen = [
        probe.trap_assert(f64::NAN).status,
        probe
            .trap_oob(b"abc", 99)
            .map_err(|e| e.to_string())?
            .status,
        probe.trap_div(1, 0).status,
        probe.trap_cast(f64::NAN).status,
        probe.trap_region(17).status,
        probe.trap_stack(0).status,
        probe.trap_indirect(5).status,
    ];
    seen.sort_unstable();
    assert_eq!(seen, [70, 71, 72, 73, 74, 75, 76]);
    assert_eq!(core.ping(1).outcome(), Outcome::Value(3));
    Ok(())
}

#[test]
fn a_missing_or_foreign_library_is_refused_not_trusted() {
    // Missing file.
    assert!(matches!(
        CoreLib::open(std::path::Path::new("/nonexistent/librustsale_core.so")),
        Err(BridgeError::Open { .. })
    ));
    // A real shared library that is not the Rul core: the exports are missing, so it is refused
    // at load time instead of being called with a guessed signature.
    if let Some(core) = core_path() {
        let probe_as_core = core.with_file_name(
            core.file_name()
                .and_then(|n| n.to_str())
                .map_or_else(String::new, |n| {
                    n.replace("rustsale_core", "rustsale_probe")
                }),
        );
        if probe_as_core.exists() {
            assert!(matches!(
                CoreLib::open(&probe_as_core),
                Err(BridgeError::Symbol { .. })
            ));
        }
    }
}

#[cfg(unix)]
#[test]
fn a_library_writable_by_others_is_refused_before_dlopen() -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    if skip() {
        return Ok(());
    }
    let core = core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set")?;
    let dir = std::env::temp_dir().join(format!("abi_bridge_perm_{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let copy = dir.join("librustsale_core.so");
    std::fs::copy(&core, &copy).map_err(|e| e.to_string())?;
    std::fs::set_permissions(&copy, std::fs::Permissions::from_mode(0o666))
        .map_err(|e| e.to_string())?;
    let refused = CoreLib::open(&copy);
    let _ = std::fs::remove_dir_all(&dir);
    assert!(matches!(refused, Err(BridgeError::Open { .. })));
    Ok(())
}

/// Descriptors that point at a staged plugin image: the sealed memfd or a file under `base`.
/// Counting only these keeps the leak check exact while other tests in this binary open
/// libraries on parallel threads.
fn plugin_fds(base: &std::path::Path) -> usize {
    let Ok(entries) = std::fs::read_dir("/proc/self/fd") else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .filter_map(|e| std::fs::read_link(e.path()).ok())
        .filter(|target| {
            target.to_string_lossy().starts_with("/memfd:rul-plugin") || target.starts_with(base)
        })
        .count()
}

/// The AI rule plugin loader stages real Rul AOT bytes (the core image, which lacks the AI rule
/// exports) through both paths and refuses them at symbol resolution, leaking no descriptor,
/// mapping or file. The full classify/policy round trip runs in `rul-core/harness`.
#[cfg(target_os = "linux")]
#[test]
fn ai_rule_loader_stages_real_rul_images_and_refuses_missing_exports() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let core = core_path().ok_or("RUSTSALE_RUL_CORE_LIB is not set")?;
    let bytes = std::fs::read(&core).map_err(|e| e.to_string())?;
    abi_bridge::plugin::check_image(&bytes).map_err(|e| e.to_string())?;
    let base = stage::make_private_dir(&std::env::temp_dir()).map_err(|e| e.to_string())?;
    let before = plugin_fds(base.path());
    for _ in 0..50 {
        match AiRulePlugin::load_image(&bytes, base.path()) {
            Err(BridgeError::Symbol { name, .. }) => assert_eq!(name, "rul_ai_classify_intent"),
            other => return Err(format!("memfd load must fail on the symbol: {other:?}")),
        }
        match AiRulePlugin::load_image_from_private_dir(&bytes, base.path()) {
            Err(BridgeError::Symbol { .. }) => {}
            other => {
                return Err(format!(
                    "private-dir load must fail on the symbol: {other:?}"
                ));
            }
        }
    }
    assert_eq!(
        plugin_fds(base.path()),
        before,
        "a failed load leaked a descriptor"
    );
    let left = std::fs::read_dir(base.path())
        .map_err(|e| e.to_string())?
        .count();
    assert_eq!(left, 0, "the private-dir fallback left files behind");
    let maps = std::fs::read_to_string("/proc/self/maps").map_err(|e| e.to_string())?;
    assert!(
        !maps.lines().any(stage::is_memfd_mapping),
        "a failed load left an image mapped"
    );
    Ok(())
}

#[test]
fn conversation_exports_answer_and_report_application_errors() -> Result<(), String> {
    if skip() {
        return Ok(());
    }
    let lib = open_core()?;
    let request = br#"{"op":"channel_parse","input":{"channels":["zalo","ZALO"]}}"#;
    let mut out = vec![0_u8; 4096];
    let result = lib
        .conv_util(request, &mut out)
        .map_err(|e| e.to_string())?;
    let Outcome::Value(written) = result.outcome() else {
        return Err(format!("conv_util did not run: {result:?}"));
    };
    let written = usize::try_from(written).map_err(|_| format!("negative answer {written}"))?;
    let text = std::str::from_utf8(out.get(..written).ok_or("answer exceeds the buffer")?)
        .map_err(|e| e.to_string())?;
    assert!(text.contains("\"ok\":true"), "unexpected answer: {text}");

    // A buffer that is too small is an application error (-102) with status 0, never a trap.
    let mut tiny = [0_u8; 8];
    let small = lib
        .conv_util(request, &mut tiny)
        .map_err(|e| e.to_string())?;
    assert_eq!(small.outcome(), Outcome::Value(-102));

    // Not JSON -> -100; unknown channel -> -104. The host stays alive.
    let bad = lib
        .conv_normalize(b"not json", &mut out)
        .map_err(|e| e.to_string())?;
    assert_eq!(bad.outcome(), Outcome::Value(-100));
    let unknown = lib
        .conv_normalize(br#"{"channel":"fax"}"#, &mut out)
        .map_err(|e| e.to_string())?;
    assert_eq!(unknown.outcome(), Outcome::Value(-104));
    assert_eq!(lib.ping(1).outcome(), Outcome::Value(3));
    Ok(())
}
