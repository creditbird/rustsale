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

**Version.** `rustsale_core_abi_version()` returns `1`. The host refuses any other value. Adding the two `rustsale_conv_*`
exports (#135) keeps version `1` (additive, see the header).

**Out buffers and `OUT_TOO_SMALL` (host rule, #135).** The host calls every buffer-out export with a 64 KiB output
buffer. On `RUSTSALE_E_OUT_TOO_SMALL` (`-102`, nothing written) it retries **once** with `RUSTSALE_BUF_MAX`
(1,000,000 bytes); a second `-102` is the error `out_too_small` (the caller must ask for a smaller page).
Page-shaped commands therefore bound their page size so an answer fits 1,000,000 bytes. Requests above 512 KiB are
refused by the host (`invalid_request`) before the call. The call runs on a blocking thread, never on the UI thread.

## 2. Exports

Each declaration in `rustsale_core.h` belongs to exactly one library (header sections in brackets):

**`librustsale_db`** (#133 A1, `[DB LIBRARY]`, declared only under `RUSTSALE_ABI_DB_LIB`). A separate
`cap FFI` library that owns SQLite, see [`rul-core-db.md`](rul-core-db.md):

| Export | Signature | Purpose |
|---|---|---|
| `rustsale_db_exec` | `(req, out)` | `db.open`, `db.close`, `db.info` |
| `rustsale_crm_exec` | `(req, out)` | `leads.*`, `util.lower`, `util.likePattern` |

**`librustsale_core`** (#132, `[IMPLEMENTED]`, always declared). The shipped core exports these five
(the three core exports plus the two conversation exports linked by #135) and nothing else; `nm -D` on a fresh
build lists exactly them. It exports no `rustsale_probe_*` and no `rul_ai_*` symbol.

| Export | Signature | Purpose |
|---|---|---|
| `rustsale_core_abi_version` | `()` | `1` |
| `rustsale_core_ping` | `(i64)` | `token*2+1` — liveness |
| `rustsale_core_buf_echo` | `(in, out)` | copies `min(in,out)` bytes, returns the count |
| `rustsale_conv_util` | `(req, out)` | #133 B (#141), linked into the core by #135: phone / E.164 / JID helpers, MIME + reaction, channel parse, channel-set filter. See [CONVERSATIONS.md](CONVERSATIONS.md) |
| `rustsale_conv_normalize` | `(raw, out)` | #133 B (#141), linked by #135: one raw Zalo / WhatsApp event or one Messenger batch → unified message(s) |

**`librustsale_probe`** (test-only, never shipped, `#ifdef RUSTSALE_ABI_TEST_PROBES`). Source
`rul-core/src/rustsale_probe.rls`; it declares `cap DIVERGE`, which the `CAP_NONE` core must not.

| Export | Signature | Trap |
|---|---|---|
| `rustsale_probe_trap_assert` | `(f64)` | NaN / Inf → 70 |
| `rustsale_probe_trap_oob` | `(in,i64)` | `idx>=len` → 71 |
| `rustsale_probe_trap_div` | `(i64,i64)` | `b==0` → 72 |
| `rustsale_probe_trap_cast` | `(f64)` | NaN / `1e300` → 73 |
| `rustsale_probe_trap_region` | `(i64)` | region slot larger than the 16-byte region → 74 |
| `rustsale_probe_trap_stack` | `(i64)` | unbounded recursion → 75 |
| `rustsale_probe_trap_indirect` | `(i64)` | `CallIndirect` index outside the 1-entry table → 76 |

Until #134-follow-up the four `CONTRACT/BOUNDS/DIV/CAST` probes were built into the core (Alice M3 on
PR #137). They now live only in the probe library; `the_shipped_core_has_no_probe_exports` asserts that
`ProbeLib::open(core)` fails on the first probe symbol and that the core image contains no
`rustsale_probe_` string. `all_seven_trap_statuses_are_forced_from_real_exports` asserts the probe
statuses are exactly `[70..=76]`.

**AI rule plugin images** (#134, `#ifdef RUSTSALE_ABI_AI_RULE_PLUGIN`). Exported by each hot-compiled
`rul-core/src/ai_rules.rls` image, not by the core. Loaded by `abi_bridge::AiRulePlugin` (§3); details
in [AI_RULE_PLUGINS.md](AI_RULE_PLUGINS.md).

| Export | Signature | Result |
|---|---|---|
| `rul_ai_classify_intent` | `(const rul_slice_t *text)` | intent code (`i64`) |
| `rul_ai_policy_decide` | `(lower, unaccented, ctx, f64 confidence, f64 min_confidence)` | policy decision (`i64`) |

Reserved Phase 1 contract (declared under `RUSTSALE_ABI_PHASE1_RESERVED`; no library may export one;
**#133 implements them** and moves each declaration into `[IMPLEMENTED]` in its own PR):

| Owner | Export | Role |
|---|---|---|
| #133 A1 (done) | `rustsale_db_exec(req, out)` / `rustsale_crm_exec(req, out)` | in `librustsale_db` (`cap FFI`), replacing the draft `rustsale_db_open/close/schema_version`: `db.open/close/info` and `leads.*`, see [`rul-core-db.md`](rul-core-db.md) |
| #133 A2 | deals, categories, templates, campaigns, settings on `rustsale_crm_exec` | same dispatcher |
| #133 | `rustsale_conv_filter(req, out)` | multi-channel filter → timeline page |

The two former `#134` reservations (`rustsale_ai_rule_eval`, `rul_ai_eval_rule`) were replaced by the
real plugin signatures above.

State note for #133: the landing pad frees per-call scratch regions, so durable state lives in SQLite
(WAL), not in Rul regions between calls.

## 3. Bridge and layering

```
native/                       NSH module crate  #![forbid(unsafe_code)]
  src/rul_core.rs             RulCore module + typed Api (one method per export), error mapping
  abi_bridge/                 the ONLY crate with `unsafe`: dlopen / LoadLibraryW RAII loader
    src/lib.rs                CoreLib / ProbeLib: typed handles, one method per export, symbol name and
                              signature pinned inside the crate. The generic symbol caller is private,
                              so no safe code can call an arbitrary pointer or symbol.
                              AbiResult::outcome() -> Value | Trap | AbiError
    src/plugin.rs             AiRulePlugin: AI rule plugin image loader (ELF check, sealed memfd,
                              private-dir fallback), typed classify_intent / policy_decide.
                              `fault-fixtures` feature: FaultyPlugin / DivergePlugin (tests only)
    tests/rul_core.rs         end-to-end against the real .so
rul-core/harness/             rustsale-rul-harness, `unsafe_code = "deny"`, no unsafe: compiles
                              ai_rules.rls and loads the image through abi_bridge::AiRulePlugin
```

**Closed typed surface (B1).** Outside `abi_bridge` the only way to reach the library is a typed method
(`CoreLib::ping`, `CoreLib::buf_echo`, `ProbeLib::trap_region`, …). Function-pointer types and symbol
names are resolved once at `open` and cannot be chosen by the caller, so a safe call can no longer cause
UB or SIGSEGV from a `forbid(unsafe)` crate. `compile_fail` doctests pin the boundary (private caller,
no raw `Library`, no arbitrary symbol). An export missing at load time is `BridgeError`, not UB;
a library reporting another ABI version is `BridgeError::AbiVersion`.

**AI rule plugin loader (#134 follow-up).** All `unsafe` of the plugin path lives in
`abi_bridge/src/plugin.rs`; the harness only hands over the compiled bytes. `AiRulePlugin::load_image`
first runs `check_image` (ELF64 little-endian, `ET_DYN`, host machine; no `PT_INTERP`; since #149
allow-lists: only the dynamic tags Rul AOT emits — `DT_HASH`, `DT_STRTAB`, `DT_SYMTAB`, `DT_STRSZ`,
`DT_SYMENT`, `DT_RELA`/`DT_RELASZ`/`DT_RELAENT` — and only `R_*_NONE`/`R_*_RELATIVE` relocations, so
`DT_NEEDED`, `DT_INIT*`, `DT_FILTER`, `DT_AUXILIARY`, `IRELATIVE` and symbol bindings are all refused;
the dynamic table must lie inside the image and end in `DT_NULL`), so no code runs at `dlopen`. The bytes then go into a `memfd` named `rul-plugin`, sealed
`WRITE|GROW|SHRINK|SEAL`, and are opened through `/proc/self/fd/N`. The memfd stays open in the plugin
value until it drops; field order closes the library (`dlclose`) before the descriptor. If `memfd`
fails the loader falls back to a fresh `mkdtemp` directory (`0700`), a random 24-hex file name from `getrandom` (no fallback: an error fails the load) created
`O_EXCL|O_NOFOLLOW` with mode `0600`, and removes the file right after `dlopen`. Both failures together
are `BridgeError::Image`; non-Linux hosts get `BridgeError::UnsupportedHost`. The two symbols are
resolved at load (`BridgeError::Symbol` if one is missing); there is no generic caller, and a
`compile_fail` doctest pins that.

**Load policy (M1).** Release builds load only `librustsale_core` packaged beside the executable; the
path argument / `RUSTSALE_RUL_CORE_LIB` override works only in debug builds or with `RUSTSALE_DEMO=1`.
On Unix a library file that is group- or world-writable is refused before `dlopen` (constructors run
at load).

Every `unsafe` block has a `// SAFETY:` comment (clippy `undocumented_unsafe_blocks = deny`),
`unwrap`/`expect`/`panic`/indexing are denied. `abi_bridge` has no dependencies.

NSH exports (TSX, `rustsale/native`): `RulCore.load(path?)`, `RulCore.ping(token)`,
`RulCore.selfTest()`, `RulCore.convUtil(request)`, `RulCore.convNormalize(request)` (the last two are async,
off the UI thread, with the retry rule above). `RulCore.load` falls back to `RUSTSALE_RUL_CORE_LIB`. `selfTest` forces all seven
traps 70..76 and therefore needs the probe library: `RUSTSALE_RUL_PROBE_LIB`, or
`librustsale_probe.<ext>` beside the loaded core. Like the path override it works only in debug builds
or with `RUSTSALE_DEMO=1`; a release build answers `unavailable`.
Error codes: `rul_trap` (a trap, isolated), `invalid_request` (ABI argument error, bad number),
`unavailable` (not loaded, cannot open, wrong version), `unsupported` (Rul `-104`), `out_too_small` (second `-102`).

## 4. Build

```bash
scripts/v4/build-rul-core.sh            # prints the absolute path of librustsale_core.so
scripts/v4/build-rul-core.sh /some/dir  # explicit output dir
```

It runs `rul check --shared`, `rul link --shared <stdlib modules> rul-core/src/rustsale_core.rls rul-core/src/conversations.rls`
(stdlib module linked today: `json_tape`),
`rul build --shared … --header …`, builds the test-only probe and `librustsale_db` (`rul link --shared json_tape.rls db.rls`), then runs
`scripts/v4/check-abi-header.py core=… probe=… ai-plugin=… db=…` (it also builds `ai_rules.rls` for this
check). The check runs **in both directions** (Alice M2) and fails the build when:

- a compiled export is missing from `rustsale_core.h`, has another signature, or sits in another
  library's section;
- a declaration in a library's section is not exported by that library;
- any library exports a `RESERVED` declaration;
- a generated header for one of the sections was not given.

`check-abi-header.py --self-test` runs thirteen negative and positive cases of the checker itself. Output goes outside the repo
(`${XDG_CACHE_HOME:-~/.cache}/rustsale-v4/rul-core`); the script refuses a path inside the repo.
Env: `RUL_BIN`, `RUL_STDLIB_DIR` (default `/home/arch/Project/rul/stdlib`), `RUL_TARGET`
(`x86_64|aarch64|aarch64-macos|x86_64-windows`; sets `.so`/`.dylib`/`.dll`). New stdlib modules are
added to `stdlib_modules=()` in the script.

## 5. Tests

```bash
lib=$(scripts/v4/build-rul-core.sh)
# abi_bridge: loads the real library, calls Rul, forces traps 70..76 from the probe library beside it,
# stages AI rule plugin images. `fault-fixtures` adds the trap fixtures the harness tests use.
RUSTSALE_RUL_CORE_LIB=$lib heavy-job … cargo test --manifest-path native/abi_bridge/Cargo.toml --features fault-fixtures -- --nocapture
# AI rule harness: parity with v3, trap isolation through AiRulePlugin
heavy-job … cargo test --manifest-path rul-core/harness/Cargo.toml
# native module + NSH
RUSTSALE_RUL_CORE_LIB=$lib RUSTSALE_DEMO=1 heavy-job … cargo test --manifest-path native/Cargo.toml
```

`nsh test RulCore.test.tsx` drives the same library from TSX (`RulCore.load/ping/selfTest`). The first
`nsh test` builds the headless runner (minutes on a loaded machine); later runs take seconds.
`native/` keeps `#![forbid(unsafe_code)]`: the NSH `#[module]` macros compile under it, so no
`deny`/`allow` fallback is needed.

A missing library **fails** the tests; `RUSTSALE_SKIP_RUL_TESTS=1` skips the `abi_bridge` ones on
purpose. No test is `#[ignore]`d.

**CI (`.github/workflows/nsh-v3-gates.yml`).** The composite action `.github/actions/rul-core` installs
Rul `1.2.0` (release tarball, sha256-pinned) and runs `scripts/v4/build-rul-core.sh`, exporting
`RUSTSALE_RUL_CORE_LIB`. The `native` and `native-tests` jobs use it, so the Rul-dependent tests run in
CI. `abi_bridge` is a path dependency and not a workspace member, so CI runs `cargo fmt/clippy/test -p
abi_bridge` explicitly, with and without `--features fault-fixtures`. The workflow also runs on PRs into `v4/main`.

## 6. Data isolation

v4 uses the data folder **`rustsale-v4`** (`~/.local/share/rustsale-v4` on Linux), local API port
**8807**. `Host.start` and `check_data_dir` refuse any path component starting with
`com.rustsale.crm` (live v2 `com.rustsale.crm`, running v3 `com.rustsale.crm.v3-dev`), in any letter
case, and refuse `..`. `Demo` never seeds `rustsale-v4`. v3's database is never opened.

The NSH app itself is isolated too (B3): `nsh.json` has id `com.rustsale.crm.v4` (not the v3 id) and
`"dataDir": "${homeDir}/.local/share/rustsale-v4/nsh"`. NSH 0.8.1 keeps `Storage` and the webview
profile in `support_dir()/<id>` unless `dataDir` is set, so without it v4 would share the license
session with the v3 prod app. The test `nsh_storage_never_shares_the_v3_app_folder` asserts both
`nsh.json` files declare a v4 id, a `dataDir` under `rustsale-v4`, and differ from every v3 id/folder.
The `com.rustsale.crm` prefix refusal above applies to the *core* DB directory only; the NSH `dataDir`
sits under `rustsale-v4/`, so there is no conflict.

## 7. UI routing to the core (issue #135)

`app/stores/coreBridge.ts` is the one import point of the Conversation, Contacts and Rule AI screens for the native
modules. `app/stores/coreRoute.ts` picks, per command (`Module.command`), the legacy `rustsale-core` (default) or the
Rul core; `app/stores/rulPort.ts` is the Rul side (`RUL_HANDLERS`, `connectRulCore`). A command enters `RUL_PARITY`
only when a Rul handler returns the legacy JSON shape **and** a test shows the same answer as the legacy core.

State at #135: `RUL_PARITY` is **empty**. `rustsale_conv_util` / `rustsale_conv_normalize` are reachable from TSX
(`RulCore.convUtil/convNormalize`, tested against the real library in `native/RulConv.test.tsx`) but no legacy
`Conversations.*` / `ConversationActions.*` command is their equivalent: those read the database (timeline, inbox,
CRM = #133 part A). `ConversationNetwork.*` stays on the legacy core. While parity is empty the library is not loaded
by the app (`connectRulCore` returns false before `RulCore.load`), so release behaviour is unchanged. Kill switch:
`setMode("legacy")`.
