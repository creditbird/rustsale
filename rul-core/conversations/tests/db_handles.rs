//! RS-V4 #228 (N5): worker handle table 53-bit layout (`salt << 36 | gen << 4 | slot`) and slot
//! retirement at `GEN_MASK` (`0xffff_ffff`) so handle generations never wrap (no ABA).

use rustsale_rul_conversations::db::{self, GEN_MASK, GEN_SHIFT, SALT_MASK, SALT_SHIFT, SLOT_MASK};
use rustsale_rul_conversations::plugin::{compile_db, Call};
use serde_json::{json, Value};

type Res<T> = Result<T, Box<dyn std::error::Error>>;

/// `Number.MAX_SAFE_INTEGER` (`2^53 - 1`): every handle must fit here to stay exact in JS.
const JS_MAX_SAFE_INT: i64 = (1_i64 << 53) - 1;

fn field(v: &Value, name: &str) -> Res<i64> {
    v.pointer(&format!("/ok/{name}"))
        .and_then(Value::as_i64)
        .ok_or_else(|| format!("missing /ok/{name} in {v}").into())
}

#[test]
fn handle_layout_fits_js_safe_int_and_retires_slot_instead_of_wrapping() -> Res<()> {
    // Compile-time bit-budget check: 17-bit salt + 32-bit generation + 4-bit slot = 53 bits.
    let max_handle = (SALT_MASK << SALT_SHIFT) | (GEN_MASK << GEN_SHIFT) | SLOT_MASK;
    assert_eq!(max_handle, JS_MAX_SAFE_INT);

    let rls = db::handle_table_probe_module()?.render()?;
    let img = compile_db(&rls)?;
    let lib = img.load(&std::env::temp_dir())?;
    let req = serde_json::to_vec(&json!({"op": "test.handleWrap"}))?;
    let Call::Ok(bytes) = lib.db(&req, 65_536)? else {
        return Err("test.handleWrap did not return Call::Ok".into());
    };
    let v: Value = serde_json::from_slice(&bytes)?;

    let salt = field(&v, "salt")?;
    assert!(
        (1..=SALT_MASK).contains(&salt),
        "salt out of 1..=SALT_MASK: {salt}"
    );

    // 1. First open on slot 0 (gen = 1), then close.
    assert_eq!(field(&v, "s0")?, 0);
    let h1 = field(&v, "h1")?;
    assert!(
        (1..=JS_MAX_SAFE_INT).contains(&h1),
        "h1 not a safe JS int: {h1}"
    );
    assert_eq!(h1 & SLOT_MASK, 0);
    assert_eq!((h1 >> GEN_SHIFT) & GEN_MASK, 1);
    assert_eq!(h1 >> SALT_SHIFT, salt);
    assert_eq!(field(&v, "gH1Live")?, 1001);
    assert_eq!(field(&v, "gH1Closed")?, 0);

    // 2. Forced generation near max (GEN_MASK - 1 -> GEN_MASK): still exact in JS, stale h1 dead.
    assert_eq!(field(&v, "sMax")?, 0);
    let h_max = field(&v, "hMax")?;
    assert!(
        (1..=JS_MAX_SAFE_INT).contains(&h_max),
        "h_max not a safe JS int: {h_max}"
    );
    assert_eq!(h_max & SLOT_MASK, 0);
    assert_eq!((h_max >> GEN_SHIFT) & GEN_MASK, GEN_MASK);
    assert_eq!(h_max >> SALT_SHIFT, salt);
    assert_eq!(field(&v, "gHmaxLive")?, 2002);
    assert_eq!(field(&v, "gH1AtMax")?, 0);

    // 3. Closing h_max retires slot 0 instead of wrapping gen back to 1; next open picks slot 1,
    //    and both stale h1 and h_max stay rejected.
    assert_eq!(field(&v, "gHmaxClosed")?, 0);
    assert_eq!(field(&v, "sAfter")?, 1);
    let h_after = field(&v, "hAfter")?;
    assert!(
        (1..=JS_MAX_SAFE_INT).contains(&h_after),
        "h_after not a safe JS int: {h_after}"
    );
    assert_eq!(h_after & SLOT_MASK, 1);
    assert_eq!((h_after >> GEN_SHIFT) & GEN_MASK, 1);
    assert_eq!(h_after >> SALT_SHIFT, salt);
    assert_eq!(field(&v, "gHafterLive")?, 3003);
    assert_eq!(field(&v, "gH1After")?, 0);
    assert_eq!(field(&v, "gHmaxAfter")?, 0);

    // 4. Forged handles against live slot 1 are all rejected.
    assert_eq!(field(&v, "gForged0")?, 0);
    assert_eq!(field(&v, "gForgedNeg")?, 0);
    assert_eq!(field(&v, "gForgedBig")?, 0);
    assert_eq!(field(&v, "gForgedGen0")?, 0);
    assert_eq!(field(&v, "gForgedWgen")?, 0);
    assert_eq!(field(&v, "gForgedWsalt")?, 0);

    // 5. All 16 slots retired -> h_slot() returns -1 (db.open returns MSG_TOO_MANY).
    assert_eq!(field(&v, "sFull")?, -1);
    Ok(())
}

#[test]
fn worker_image_uses_53bit_handle_layout_and_has_no_test_hook() -> Res<()> {
    let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/rustsale_worker.rls");
    let text = std::fs::read_to_string(p)?;
    assert!(
        !text.contains("op_test_handle_wrap"),
        "test-only probe op must never appear in rustsale_worker.rls"
    );
    assert!(
        text.contains("const_i64=4294967295"),
        "worker image must use 32-bit GEN_MASK (0xffff_ffff)"
    );
    assert!(
        text.contains("const_i64=131071"),
        "worker image must use 17-bit SALT_MASK (0x1_ffff)"
    );
    assert!(
        text.contains("const_i64=36"),
        "worker image must shift salt by 36 bits"
    );
    Ok(())
}
