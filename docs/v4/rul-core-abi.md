# RustSale v4 — Rul core C-ABI, bridge and build (issue #132)

Contract header: [`rul-core/abi/rustsale_core.h`](../../rul-core/abi/rustsale_core.h) ·
Rul spec: `/home/arch/Project/rul/docs/rul_v1_1_v1_2_rfc.md` §2.2 (Section 5d `RLFX` v1) ·
Layers: see [ARCHITECTURE.md](ARCHITECTURE.md).

## 1. The contract in one page

Every export returns `rul_abi_result_t { int32 status; uint32 reserved; uint64 bits; }`.

| `status` | Meaning | `bits` |
|---|---|---|
| `0` | The call ran | result: `i64`, or `f64` bit pattern for `ret=f64` |
| `-1..-4` | ABI argument error, raised **before** any Rul code runs: `-1` null descriptor, `-2` bad pointer, `-3` length out of bounds, `-4` buffers overlap | `0` |
| `70..76` | The Rul function trapped; the landing pad unmapped its scratch memory and returned. **The host process is alive and the library stays usable** | `0` |

| Trap | Name | Typical cause |
|---|---|---|
| 70 | `CONTRACT_FAILED` | `AssertContract` on NaN/Inf |
| 71 | `BOUNDS_OOB` | region index out of bounds |
| 72 | `INT_DIV_ERR` | `x / 0`, `i64::MIN / -1` |
| 73 | `CAST_ERR` | `f64 → i64` NaN or out of range |
| 74 | `REGION_OOM` | internal region could not grow |
| 75 | `STACK_OVERFLOW` | call depth / stack budget |
| 76 | `INDIRECT_CALL_OOB` | `CallIndirect` index outside table |

**Application errors are not ABI statuses.** They come back with `status == 0` and a negative `i64`
(`RUSTSALE_E_INVALID_REQUEST -100` … `RUSTSALE_E_REFUSED -106`, see the header). A value `>= 0` is
success, usually a byte count.

**Buffers belong to the caller.** Rul never allocates, grows, frees or unmaps them. Input
(`const rul_slice_t *`) is valid for the call only. Output (`rul_slice_mut_t *`) has the capacity in
`byte_len`; the export returns the bytes written, or `RUSTSALE_E_OUT_TOO_SMALL` and writes nothing.
Maximum `RUSTSALE_BUF_MAX = 1,000,000` bytes per buffer (the Rul `loop_bound` ceiling). Payloads are
UTF-8 JSON. In and out buffers must not overlap.

**Threading.** One call at a time per loaded library; the host serializes with a `Mutex`.

**Version.** `rustsale_core_abi_version()` returns `1`. The host refuses any other value.

## 2. Exports

Implemented by #132 (built into `librustsale_core`, verified against the compiled library on every
build):

| Export | Signature | Purpose |
|---|---|---|
| `rustsale_core_abi_version` | `()` | `1` |
| `rustsale_core_ping` | `(i64)` | `token*2+1` — liveness |
| `rustsale_core_buf_echo` | `(in, out)` | copies `min(in,out)` bytes, returns the count |
| `rustsale_probe_trap_div` | `(i64,i64)` | `b==0` → trap 72 |
| `rustsale_probe_trap_oob` | `(in,i64)` | `idx>=len` → trap 71 |
| `rustsale_probe_trap_cast` | `(f64)` | NaN / `1e300` → trap 73 |
| `rustsale_probe_trap_assert` | `(f64)` | NaN / Inf → trap 70 |
| `rustsale_probe_trap_stack` | `(i64)` | trap 75; lives in `librustsale_probe` (needs `cap DIVERGE`, test-only, never shipped) |

Traps 74 and 76 are not forced by a RustSale probe (they are covered by Rul's own conformance suite).

Reserved Phase 1 contract (declared in the header under `RUSTSALE_ABI_PHASE1_RESERVED`; **#133 and
#134 implement them** and move each declaration into the implemented block in their own PR):

| Owner | Export | Role |
|---|---|---|
| #133 | `rustsale_db_open(path)` / `rustsale_db_close()` / `rustsale_db_schema_version()` | SQLite WAL open + migrations; the core re-checks the `rustsale-v4` data-dir rule |
| #133 | `rustsale_crm_exec(req, out)` | JSON op dispatcher for leads, deals, categories, templates, campaigns, settings |
| #133 | `rustsale_conv_normalize(raw, out)` | one raw channel event → unified message |
| #133 | `rustsale_conv_filter(req, out)` | multi-channel filter → timeline page |
| #134 | `rustsale_ai_rule_eval(req, out)` | evaluates the rule set for one lead |
| #134 | `rul_ai_eval_rule(i64,i64)` | entry point of every hot-compiled `CAP_NONE` customer rule plugin library |

State note for #133: the landing pad frees per-call scratch regions, so durable state lives in SQLite
(WAL), not in Rul regions between calls.

## 3. Bridge and layering

```
native/                       NSH module crate  #![forbid(unsafe_code)]
  src/rul_core.rs             RulCore module + typed Api (one method per export), error mapping
  abi_bridge/                 the ONLY crate with `unsafe`: dlopen / LoadLibraryW RAII loader
    src/lib.rs                RulLib (Drop closes once), call0/call_i64/call_i64_i64/call_f64/
                              call_buf_i64/call_buf_buf, AbiResult::outcome() -> Value | Trap | AbiError
    tests/rul_core.rs         end-to-end against the real .so
```

Every `unsafe` block has a `// SAFETY:` comment (clippy `undocumented_unsafe_blocks = deny`),
`unwrap`/`expect`/`panic`/indexing are denied. `abi_bridge` has no dependencies.

NSH exports (TSX, `rustsale/native`): `RulCore.load(path?)`, `RulCore.ping(token)`,
`RulCore.selfTest()`. `RulCore.load` falls back to `RUSTSALE_RUL_CORE_LIB`.
Error codes: `rul_trap` (a trap, isolated), `invalid_request` (ABI argument error, bad number),
`unavailable` (not loaded, cannot open, wrong version).

## 4. Build

```bash
scripts/v4/build-rul-core.sh            # prints the absolute path of librustsale_core.so
scripts/v4/build-rul-core.sh /some/dir  # explicit output dir
```

It runs `rul check --shared`, `rul link --shared <stdlib modules> rul-core/src/rustsale_core.rls`,
`rul build --shared … --header …`, builds the test-only probe, then runs
`scripts/v4/check-abi-header.py`, which **fails the build** when a compiled export is missing from
`rustsale_core.h` or has another signature. Output goes outside the repo
(`${XDG_CACHE_HOME:-~/.cache}/rustsale-v4/rul-core`); the script refuses a path inside the repo.
Env: `RUL_BIN`, `RUL_STDLIB_DIR` (default `/home/arch/Project/rul/stdlib`), `RUL_TARGET`
(`x86_64|aarch64|aarch64-macos|x86_64-windows`; sets `.so`/`.dylib`/`.dll`). New stdlib modules are
added to `stdlib_modules=()` in the script.

## 5. Tests

```bash
lib=$(scripts/v4/build-rul-core.sh)
# abi_bridge: loads the real library, calls Rul, forces traps 70/71/72/73/75
RUSTSALE_RUL_CORE_LIB=$lib heavy-job … cargo test --manifest-path native/abi_bridge/Cargo.toml -- --nocapture
# native module + NSH
RUSTSALE_RUL_CORE_LIB=$lib RUSTSALE_DEMO=1 heavy-job … cargo test --manifest-path native/Cargo.toml
```

`nsh test RulCore.test.tsx` drives the same library from TSX (`RulCore.load/ping/selfTest`). The first
`nsh test` builds the headless runner (minutes on a loaded machine); later runs take seconds.
`native/` keeps `#![forbid(unsafe_code)]`: the NSH `#[module]` macros compile under it, so no
`deny`/`allow` fallback is needed.

A missing library **fails** the tests; `RUSTSALE_SKIP_RUL_TESTS=1` skips the `abi_bridge` ones on
purpose.

## 6. Data isolation

v4 uses the data folder **`rustsale-v4`** (`~/.local/share/rustsale-v4` on Linux), local API port
**8807**. `Host.start` and `check_data_dir` refuse any path component starting with
`com.rustsale.crm` (live v2 `com.rustsale.crm`, running v3 `com.rustsale.crm.v3-dev`), in any letter
case, and refuse `..`. `Demo` never seeds `rustsale-v4`. v3's database is never opened.
