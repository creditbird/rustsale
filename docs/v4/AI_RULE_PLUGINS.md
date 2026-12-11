# AI Rule & Lead-Triage plugins (`CAP_NONE`, hot-compiled) — RS-V4 #134

Epic #131 · Issue #134 · built on #132 (C-ABI contract, PR #137, in `v4/main`) · loader on `native/abi_bridge` since the #134 follow-up

The v3 heuristic AI rules (`crates/rustsale-core/src/ai`) are ported to a Rul v1.2 plugin,
`rul-core/src/ai_rules.rls`. The host compiles it **in-process** from `.rls` text (assemble →
O(N) verify → AOT codegen → `ET_DYN` image), `dlopen`s it and calls two C-ABI exports. A
tenant-specific forbidden-word list is a re-render of the data segments plus a hot recompile.

| v3 (Rust) | v4 plugin export |
|---|---|
| `IntentClassifier::classify_heuristics(text)` | `rul_ai_classify_intent` |
| `PolicyGate::evaluate_proposed_reply(reply, intent, confidence, evidence)` | `rul_ai_policy_decide` |

Out of scope (stay in the host / later issues): `detect_lang` (`detected_language`), the
LLM fallback in `IntentClassifier::classify` (below 0.80 confidence), the reason **strings**
(the plugin returns reason bits; the host formats the Vietnamese text), and
`max_auto_approved_discount_percent` (v3 never reads it). v3 has no numeric lead score; the
"lead scoring" of this issue is the intent + reply-policy triage above.

## Why it is safe to hot-load customer rules

* `cap NONE`: no syscalls, FFI, threads, heap growth, `DIVERGE` (recursion / unbounded loops).
  `plugin::compile_ai_rule_plugin` rejects any other capability mask **before** verification
  (`cap CLOCK`, `NET`, `FS_*`, `FFI`, `STDIO`, `TASK`, `DIVERGE`, `NET_RING` are each tested).
* The plugin must export exactly the AI rule ABI: `rul_ai_classify_intent` (`buf_ro` → `i64`)
  and `rul_ai_policy_decide` (`buf_ro, buf_ro, buf_ro, f64, f64` → `i64`), checked against the
  program's export metadata before codegen. Anything else is `PluginError::ExportSignature`.
* Every `Loop` carries a `loop_bound` proof (a loop without one needs `cap DIVERGE` and fails verification with `MissingCapability`),
  so every call terminates; exceeding the bound at run time traps 70.
* Buffers are caller-owned and read-only (`buf_ro`, `region_decl` max 262 144 bytes); the
  export prologue validates lengths and returns a negative status instead of reading.
* Any runtime fault returns `rul_abi_result_t.status` 70..76 through the landing pad; the host
  process and the loaded image stay usable (`src/plugin_tests.rs`, 5 000 consecutive traps).

| status | meaning | reachable under `cap NONE` | test |
|---|---|---|---|
| 70 | contract failed / `loop_bound` exceeded | yes | `rul_fault_contract70`, `rul_fault_loop_bound70` |
| 71 | region index out of bounds | yes | `rul_fault_oob71` |
| 72 | integer division by zero, `i64::MIN / -1` | yes | `rul_fault_div72` |
| 73 | f64 → i64 cast NaN / out of range | yes | `rul_fault_cast73` |
| 74 | region grow on a caller-pinned buffer | yes | `rul_fault_grow74` |
| 75 | stack depth | **no** — recursion needs `cap DIVERGE`, refused by both compile paths | `faulty_diverge_recursion.rls`, crate-internal test-only path |
| 76 | indirect call index outside the table | yes | `rul_fault_indirect76` |
| < 0 | ABI argument error (null / bounds / overlap) | — | wrong ctx record length → -3 |

Fixtures: `rul-core/harness/fixtures/`. They are called through `abi_bridge::plugin::fault_fixtures`
(`FaultyPlugin::contract70`, `oob71`, `div72`, …, `DivergePlugin::recurse75`), which exists only with
the `fault-fixtures` feature; the harness enables it as a dev-dependency, so no shipped build has a
fixture caller.

## ABI

Types are byte-identical to Section 5d (`rul_slice_t`, `rul_slice_mut_t`, `rul_abi_result_t`)
and to `rul-core/abi/rustsale_core.h`, where the two exports are declared under
`#ifdef RUSTSALE_ABI_AI_RULE_PLUGIN` and checked against the compiled `ai_rules.rls` image by
`scripts/v4/check-abi-header.py` in both directions.

```c
/* text_unaccented = remove_vietnamese_accents(message.trim().to_lowercase()) */
rul_abi_result_t rul_ai_classify_intent(const rul_slice_t *text_unaccented);

/* reply_lower = reply.to_lowercase(); reply_unaccented = remove_vietnamese_accents(reply_lower) */
rul_abi_result_t rul_ai_policy_decide(const rul_slice_t *reply_lower,
                                      const rul_slice_t *reply_unaccented,
                                      const rul_slice_t *ctx /* int64_t[8] */,
                                      double confidence, double min_confidence);
```

Unicode lower-casing and the v3 accent fold stay on the host (`harness/src/normalize.rs`, a
char-for-char port checked against v3 by `tests/tables_sync.rs`). Because the fold is a
per-character map, `lower.contains(kw) ⇒ fold(lower).contains(fold(kw))`, so searching only the
folded text for the folded keyword is equivalent to v3's `lower ∋ kw || unaccented ∋ kw_unacc`
(asserted for every keyword).

### Classify result (`bits`)

| bits | field |
|---|---|
| 0..7 | intent: 0 asking_price, 1 product_inquiry, 2 schedule_meeting, 3 complaint, 4 unsubscribe, 5 general_inquiry |
| 8..15 | confidence × 100 (50 empty text, 60 unclassified) |
| 16..31 | 1-based index of the matched keyword in `tables::INTENT_KEYWORDS` (0 = none) |

### Policy context record (`ctx`, 8 × i64, money in integer VND)

| idx | field |
|---|---|
| 0 | intent code of the customer message |
| 1 | flags: 1 review complaints, 2 review price quotes, 4 deal threshold set, 8 deal value set |
| 2 | deal threshold (`require_review_for_deals_above`) |
| 3 | deal value (`evidence.deal_value`) |
| 4 | lead value (`evidence.lead_value`) |
| 5 | number of known products |
| 6 | `reply.trim().len()` in bytes |
| 7 | reserved, 0 |

### Policy result (`bits`)

| bits | field |
|---|---|
| 0..7 | decision: 0 approve_auto, 1 require_review, 2 reject |
| 8..31 | reason bits in v3 push order: 1 forbidden word · 2 unsubscribe + sales push · 4 unsubscribe not confirmed · 8 low confidence · 16 complaint · 32 high-value deal · 64 price without catalog · 128 price commitment · 256 reply too short |
| 32..62 | forbidden-word hit mask (bit *i* = word *i* of the active list, max 31 words) |

## Keyword tables

`rul-core/harness/src/tables.rs` is the single source of truth (v3 tables, in v3 order). The
`data seg` block at the end of `ai_rules.rls` is generated from it:

```sh
RSV4_REGEN_AI_RULES=1 cargo test -p rustsale-rul-harness --test tables_sync
```

`tables_sync` fails if the committed block is stale. Segment layouts:
seg 0 `[len][confidence %][intent][bytes]`, seg 1 `[len][group][index][bytes]` with groups
0 forbidden (folded, searched in the folded reply), 1 apologetic, 2 sales push, 3 price mention
(searched in the lower-cased reply).

## Host API (`rul-core/harness`, crate `rustsale-rul-harness`)

```rust
let rules = AiRulesPlugin::bundled()?;                       // v3 default words
let tenant = AiRulesPlugin::with_forbidden_words(&words)?;   // hot recompile
let intent = rules.classify("Shop ơi giá bao nhiêu?")?;       // IntentVerdict
let verdict = rules.decide(reply, &PolicyContext::v3_default(intent.intent, 0.95))?;
```

### Safe API boundary

The only public calls into a loaded image are `LoadedPlugin::classify_intent(&[u8])` and
`LoadedPlugin::policy_decide(&[u8], &[u8], &[i64], f64, f64)` (and the typed `AiRulesPlugin`
on top). Their symbol names and C signatures are fixed by the crate and only work on an image
produced by `compile_ai_rule_plugin`, which checked the export metadata; anything else returns
`PluginError::ExportSignature`. There is no public "call symbol X with signature Y" API, no
public `raw()` handle and no public compile path that skips the capability check. The harness
has no generic caller at all: `LoadedPlugin` wraps `abi_bridge::AiRulePlugin`, whose two
function pointers are resolved at load and whose methods take slices. `compile_fail` doctests
pin this down in both crates (`rules.raw()` in the harness, `AiRulePlugin::call_i64` in
`abi_bridge`).

### Loading the image

`CompiledPlugin::load` checks the export metadata, then hands the bytes to
`abi_bridge::AiRulePlugin::load_image`, which does the rest. It never writes the image to a shared
path:

0. **ELF check, before anything is staged** (`abi_bridge::plugin::check_image`): ELF64
   little-endian, `ET_DYN`, the host machine, `e_phentsize = 56`; no `PT_INTERP`; exactly one
   `PT_DYNAMIC`, and its table must end in `DT_NULL`.
   * **Read where the loader reads** (#150 QA): glibc finds the dynamic table at
     `PT_DYNAMIC.p_vaddr` and ignores `p_offset`, so `check_image` resolves `p_vaddr` through the
     `PT_LOAD` that maps it (the same path as the `DT_RELA` table) and refuses the image when that
     table lies outside the file-backed part of every `PT_LOAD` or when `p_offset` points anywhere
     else. Before #150 the check read the table at `p_offset`: an image with its real table
     (`DT_NEEDED`, `DT_INIT_ARRAY`, ...) at `p_vaddr` and a clean allow-listed copy appended at the
     end of the file under `p_offset` passed, and `dlopen` ran its constructor.
   * **One meaning per address**: `PT_LOAD`s must be in ascending `p_vaddr` order, must not overlap
     in memory (`p_vaddr .. p_vaddr + p_memsz`), must have `p_filesz <= p_memsz`, and two that may
     share a page (4 KiB on x86_64, 64 KiB assumed on aarch64) must map the same file bytes there
     (equal `p_vaddr - p_offset`). The loader maps segments in order with `MAP_FIXED`, so on
     overlap the later one wins; without this rule the check could read an address through one
     segment while the loader shows another. Rul output already satisfies it (x86_64: `p_vaddr =
     p_offset`; aarch64: each segment starts in a fresh 64 KiB page).

   Since #149 the rest is **allow-lists**, not a deny-list:
   * dynamic tags: only what the Rul v1.2.0 AOT backend writes for an `ET_DYN` image (x86_64 and
     aarch64): `DT_HASH`, `DT_STRTAB`, `DT_SYMTAB`, `DT_STRSZ`, `DT_SYMENT`, `DT_RELA`,
     `DT_RELASZ`, `DT_RELAENT`, each at most once. Everything else is refused, named where known
     (`DT_NEEDED`, `DT_INIT*`, `DT_FINI*`, `DT_PREINIT_ARRAY`, `DT_FILTER`, `DT_AUXILIARY`,
     `DT_RPATH`/`DT_RUNPATH`, `DT_JMPREL`, `DT_REL`, `DT_RELR`, `DT_TEXTREL`, `DT_GNU_HASH`, ...)
     and by number otherwise;
   * relocations: if there is a `DT_RELA` table it needs `DT_RELASZ` (a multiple of 24) and
     `DT_RELAENT = 24`, must lie in the file-backed part of a `PT_LOAD`, and every entry must be
     `R_X86_64_NONE` / `R_X86_64_RELATIVE` (aarch64: `R_AARCH64_NONE` / `R_AARCH64_RELATIVE`).
     `IRELATIVE` (runs an ifunc resolver inside `dlopen`) and every symbol binding (`GLOB_DAT`,
     `JUMP_SLOT`, `64`/`ABS64`, `COPY`, TLS) are refused. `cap NONE` images have no relocations
     today; Rul emits `GLOB_DAT` only for `CAP_FFI` imports, which the harness already refuses.

   So no code of the image runs at `dlopen`, it pulls in no other library and binds no host
   symbol. A refused image returns `BridgeError::Image` and creates no memfd or file. A new Rul
   release that emits another tag or relocation type fails
   `plugin_tests.rs::rul_aot_images_pass_the_bridge_image_check` and needs the allow-list (and
   this section) reviewed, not silently widened.

1. **Default — sealed memfd.** `memfd_create("rul-plugin", MFD_CLOEXEC | MFD_ALLOW_SEALING |
   MFD_EXEC)` (retried without `MFD_EXEC` on kernels that predate it), write the image, seal it
   (`F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL`), `dlopen("/proc/self/fd/N")`.
   The fd stays open in the `AiRulePlugin` until it is dropped; field order runs `dlclose`
   first, then closes the fd. This matters because glibc matches
   loaded objects by path, so a reused fd number would make the next `dlopen` return the
   previous tenant's image. One fd per loaded plugin. Nothing exists on any filesystem; the
   mapping shows as `/memfd:rul-plugin`.
2. **Fallback — private directory** (only if memfd fails, e.g. `vm.memfd_noexec = 2`): a fresh
   directory from `mkdtemp(<tmp>/rul-plugin-XXXXXX)` (mode `0700`), the image created inside it
   under a 96-bit random name with `O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC`, mode `0600`,
   then `dlopen`, unlink, `rmdir`. The name comes only from `getrandom`; if it fails the load
   fails (#149: no weaker fallback name). A pre-planted symlink or file is never followed or
   truncated. `CompiledPlugin::load_from_private_dir(base)` forces this path. If both paths
   fail the error names both causes (`BridgeError::Image("memfd: …; private dir fallback: …")`);
   a non-Linux host gets `PluginError::UnsupportedHost`.

`LoadedPlugin::backing()` / `AiRulesPlugin::backing()` report which path was used
(`abi_bridge::ImageBacking`); `LoadedPlugin::memfd_seals()` / `AiRulePlugin::memfd_seals()` read
the seals of a memfd-backed image now (`F_GET_SEALS`, always `stage::IMAGE_SEALS` = `0xf`; `None`
for the fallback). Tests:

* `rul-core/harness/tests/image_staging.rs` (Alice's repro: 2 000 planted symlinks under the old
  predictable names plus a dangling one — victim unchanged, nothing left behind, no fd leak over
  200 reloads; 40 interleaved tenant / default images alive at once each answer with their own
  word list).
* `rul-core/harness/src/plugin_tests.rs`: traps 70..76 through `FaultyPlugin`, 5 000 repeated
  traps, `cap` refusal, the export-metadata check on both load paths, every AOT image passes
  `check_image`, default load is memfd-backed, `memfd_loaded_images_stay_sealed` (#149:
  `F_GET_SEALS` on a loaded plugin before and after a call is all four seals; none for the
  fallback).
* `native/abi_bridge/src/plugin.rs` unit tests: `check_image` accepts a plain shared object (with
  and without a `NONE`/`RELATIVE` table) and refuses each load-time tag, every tag off the
  allow-list (`DT_AUXILIARY`, `DT_FILTER`, unknown numbers, duplicates), `IRELATIVE` / `GLOB_DAT`
  / `JUMP_SLOT` / `64` anywhere in the table, malformed relocation tables, `PT_INTERP` and
  malformed / truncated bytes without panicking; `image_check_reads_the_dynamic_table_at_p_vaddr`
  (#150 PoC: `p_offset` on a clean appended table, `p_vaddr` on the real one; also inside the
  `PT_LOAD`, both fields outside it, two `PT_DYNAMIC`s) and
  `image_check_refuses_ambiguous_load_segments` (overlap, wrong order, page shared with other file
  bytes, `p_filesz > p_memsz`, wrap-around, no `PT_LOAD`); a refused image is never staged;
  `O_EXCL`/`O_NOFOLLOW` on symlink, dangling symlink and existing file; `0700` directory removed on
  drop; random names, and an error (never a weaker name) when `getrandom` fails; the staged memfd
  reports all four seals through `F_GET_SEALS` and refuses write / grow / shrink.
* `native/abi_bridge/tests/image_check_loader.rs` (#150, end to end): a real `cc`-built shared
  object whose constructor writes a marker, patched as in the QA PoC, is refused by
  `check_image`, `load_image` and `load_image_from_private_dir` with no marker written; a control
  `dlopen` of the same bytes without the gate writes the marker, so the fixture is live.
* `native/abi_bridge/tests/rul_core.rs::ai_rule_loader_stages_real_rul_images_and_refuses_missing_exports`:
  the real core image through both paths 50 times each, refused at symbol resolution, no
  plugin descriptor, file or `/memfd:rul-plugin` mapping left.

The harness has **no** `unsafe` (`unsafe_code = "deny"`, no `#[allow]`): every `unsafe` block of
the plugin path lives in `native/abi_bridge/src/plugin.rs`, each with a `// SAFETY:` comment. There
is no `unwrap`/`expect`/`panic`/indexing in library code of either crate (clippy deny). The harness
no longer depends on `libloading` or `libc`.

### Limits and v3 fallback

v4 has fixed limits that v3 does not:

| limit | v4 | v3 | error | `AiRuleLimit::code()` |
|---|---|---|---|---|
| message / reply bytes (after normalisation) | 262 144 (`region_decl`) | unlimited | `PluginError::InputTooLarge` | `AI_RULE_LIMIT_INPUT_BYTES` |
| tenant forbidden words | 31 (hit mask bits 32..62) | unlimited | `TableError::TooManyForbiddenWords` | `AI_RULE_LIMIT_FORBIDDEN_WORD_COUNT` |
| bytes per forbidden word | 1..=255 | any | `TableError::KeywordLength` | `AI_RULE_LIMIT_FORBIDDEN_WORD_LENGTH` |

Over a limit the plugin is **not** silently skipped or answered with a default: the call (or
the tenant recompile) returns the error above, and `PluginError::exceeded_limit()` returns
`Some(AiRuleLimit)`. The host must then run the v3 Rust path (`IntentClassifier` /
`PolicyGate`) for that message or tenant and log the code. Any other error is a real failure.
`tests/trap_isolation.rs::v4_limits_report_a_fallback_code_and_v3_still_answers` covers all
three codes and checks v3 still answers the oversized message.

The #134 follow-up moved the loader onto `native/abi_bridge` and replaced the RESERVED #134 block
of `rustsale_core.h` with the two exports above (the old placeholder
`rul_ai_eval_rule(int64_t amount_cents, int64_t priority)` did not match the v3 rules). A JSON
dispatcher `rustsale_ai_rule_eval` inside `librustsale_core` is not planned in this contract; if
the app needs one it gets its own issue and header entry.

## Verification

```sh
cargo test -p rustsale-rul-harness              # parity, trap isolation, tables, AOT budget
cargo run --release -p rustsale-rul-harness --bin aot_bench 1000
```

* Parity with v3 (`tests/parity_v3.rs`): 32 curated intent messages, every keyword × 5
  variants, 3 000 pseudo-random messages, 31 curated policy cases, 4 000 pseudo-random policy
  cases, and a hot-recompiled tenant word list — all compared against the v3 Rust functions
  (intent, confidence, matched keyword, decision, every reason, every forbidden word in order).
* AOT budget (release, 11th Gen Intel(R) Core(TM) i7-1195G7 @ 2.90GHz, Linux x86_64, Rul v1.2.0, 10/12/2026, `aot_bench 1000`):

| step | p50 | p99 | max |
|---|---|---|---|
| assemble (`.rls` → `RulProgram`) | 169.8 µs | 192.7 µs | 237.9 µs |
| verify | 22.0 µs | 29.7 µs | 41.0 µs |
| codegen | 29.9 µs | 38.0 µs | 95.4 µs |
| **AOT = verify + codegen** | **51.9 µs** | **65.1 µs** | 136.4 µs |
| end-to-end (`.rls` text → ELF bytes) | 222.8 µs | 249.8 µs | 376.5 µs |
| load (sealed memfd + `dlopen`) | 17.4 µs | 28.0 µs | 43.0 µs |
| `classify` call (host normalisation + ABI) | 83.7 µs | 115.9 µs | 651.5 µs |
| `decide` call (host normalisation + ABI) | 81.7 µs | 110.4 µs | 446.9 µs |

  Image size 12 880 bytes. `tests/aot_timing.rs` asserts AOT p50/p99 < 1 ms on every CI run
  (300 compiles, debug test profile with `rul` at opt-level 3: p50 108.7 µs, p99 205.0 µs).
  Per-call latency is dominated by the naive keyword scan (108 intent keywords × text length);
  a single-pass multi-pattern matcher is a possible follow-up if call volume needs it.
