//! QA #150 regression, end to end with a real shared object: `check_image` must judge the dynamic
//! table the loader will use (at `PT_DYNAMIC.p_vaddr`), not the one `p_offset` names.
//!
//! The test compiles a C shared object whose ELF constructor writes a marker file (needs `cc`,
//! which every Linux Rust toolchain already uses as its linker), applies the QA #150 PoC patch
//! (clean allow-listed dynamic table appended at end of file, `p_offset` / `p_filesz` pointed at
//! it, `p_vaddr` left on the real table), and checks that the gate and both load paths refuse it
//! with no image code run. A control then `dlopen`s the patched file directly, without the gate,
//! and expects the marker: proof the patched image is live and the gate is what stops it.
#![cfg(target_os = "linux")]
#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::indexing_slicing
)]

use std::ffi::{CString, c_char, c_int, c_void};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::process::Command;

use abi_bridge::plugin::check_image;
use abi_bridge::plugin::stage::make_private_dir;
use abi_bridge::{AiRulePlugin, BridgeError};

const PT_DYNAMIC: u32 = 2;
const RTLD_NOW: c_int = 2;

unsafe extern "C" {
    fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    fn dlclose(handle: *mut c_void) -> c_int;
}

const CTOR_C: &str = r#"
#include <stdio.h>
__attribute__((constructor)) static void ran_at_dlopen(void) {
    FILE *f = fopen(MARKER, "w");
    if (f) { fputs("image code ran at dlopen\n", f); fclose(f); }
}
long rul_ai_classify_intent(const void *a) { (void)a; return 0; }
long rul_ai_policy_decide(const void *a, const void *b, const void *c, double d, double e) {
    (void)a; (void)b; (void)c; (void)d; (void)e; return 0;
}
"#;

fn compile_ctor_so(dir: &Path, marker: &Path) -> Vec<u8> {
    let src = dir.join("ctor.c");
    let so = dir.join("ctor.so");
    std::fs::write(&src, CTOR_C).unwrap();
    let define = format!("-DMARKER=\"{}\"", marker.display());
    let out = Command::new(std::env::var_os("CC").unwrap_or_else(|| "cc".into()))
        .args(["-shared", "-fPIC", "-O1", &define, "-o"])
        .arg(&so)
        .arg(&src)
        .output()
        .expect("`cc` must be available to build the constructor fixture");
    assert!(
        out.status.success(),
        "cc failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    std::fs::read(&so).unwrap()
}

fn u16_at(e: &[u8], at: usize) -> usize {
    usize::from(u16::from_le_bytes(e[at..at + 2].try_into().unwrap()))
}

/// The QA #150 PoC patch: append a clean allow-listed dynamic table and point only `p_offset` /
/// `p_filesz` of `PT_DYNAMIC` at it.
fn poc_patch(orig: &[u8]) -> Vec<u8> {
    let phoff = usize::try_from(u64::from_le_bytes(orig[32..40].try_into().unwrap())).unwrap();
    let (phent, phnum) = (u16_at(orig, 54), u16_at(orig, 56));
    let ph = (0..phnum)
        .map(|i| phoff + i * phent)
        .find(|ph| u32::from_le_bytes(orig[*ph..ph + 4].try_into().unwrap()) == PT_DYNAMIC)
        .expect("the fixture has a PT_DYNAMIC");
    let mut e = orig.to_vec();
    let fake_off = e.len() as u64;
    // DT_HASH, DT_STRTAB, DT_SYMTAB, DT_STRSZ, DT_SYMENT, DT_NULL
    for (tag, val) in [
        (4_u64, 0x100_u64),
        (5, 0x200),
        (6, 0x300),
        (10, 0x10),
        (11, 24),
        (0, 0),
    ] {
        e.extend_from_slice(&tag.to_le_bytes());
        e.extend_from_slice(&val.to_le_bytes());
    }
    let fake_size = e.len() as u64 - fake_off;
    e[ph + 8..ph + 16].copy_from_slice(&fake_off.to_le_bytes());
    e[ph + 32..ph + 40].copy_from_slice(&fake_size.to_le_bytes());
    e
}

fn image_refusal<T>(r: Result<T, BridgeError>) -> String {
    match r {
        Err(BridgeError::Image(why)) => why,
        Err(other) => panic!("expected an image refusal, got {other}"),
        Ok(_) => panic!("expected an image refusal, the image was accepted"),
    }
}

#[test]
fn pt_dynamic_offset_vaddr_split_is_refused_and_runs_no_code() {
    let dir = make_private_dir(&std::env::temp_dir()).unwrap();
    let marker = dir.path().join("marker.txt");
    let orig = compile_ctor_so(dir.path(), &marker);

    // As compiled it carries DT_NEEDED, DT_INIT_ARRAY, ...: refused by the allow-list.
    let why = image_refusal(check_image(&orig));
    println!("[unpatched .so] refused: {why}");

    let patched = poc_patch(&orig);
    let why = image_refusal(check_image(&patched));
    println!("[PoC .so] check_image refused: {why}");
    assert!(why.contains("p_offset") && why.contains("p_vaddr"), "{why}");
    let why = image_refusal(AiRulePlugin::load_image(&patched, dir.path()));
    println!("[PoC .so] load_image refused: {why}");
    let why = image_refusal(AiRulePlugin::load_image_from_private_dir(
        &patched,
        dir.path(),
    ));
    println!("[PoC .so] load_image_from_private_dir refused: {why}");
    assert!(!marker.exists(), "image code ran although the gate refused");

    // Control: the same bytes, dlopen'ed without the gate, do run the constructor.
    let path = dir.path().join("patched.so");
    std::fs::write(&path, &patched).unwrap();
    let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
    // SAFETY: `c_path` is NUL-terminated and outlives the call; the image is the test's own
    // fixture whose only load-time code writes the marker file.
    let handle = unsafe { dlopen(c_path.as_ptr(), RTLD_NOW) };
    assert!(
        !handle.is_null(),
        "control dlopen of the patched image failed"
    );
    // SAFETY: `handle` is the non-null handle just returned by `dlopen`, closed exactly once.
    unsafe { dlclose(handle) };
    assert!(
        marker.exists(),
        "control: the patched image should run its constructor when loaded without the gate"
    );
    println!("[control] dlopen without the gate ran the constructor (marker written)");
}
