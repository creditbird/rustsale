# AI Rule & Lead-Triage plugins (`CAP_NONE`, hot-compiled) — RS-V4 #134

Epic #131 · Issue #134 · depends on #132 (C-ABI contract, PR #137, not merged when this was written)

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
  `plugin::compile_ai_rule_plugin` rejects any other capability mask **before** verification.
* Every `Loop` carries a `loop_bound` proof (a loop without one needs `cap DIVERGE` and fails verification with `MissingCapability`),
  so every call terminates; exceeding the bound at run time traps 70.
* Buffers are caller-owned and read-only (`buf_ro`, `region_decl` max 262 144 bytes); the
  export prologue validates lengths and returns a negative status instead of reading.
* Any runtime fault returns `rul_abi_result_t.status` 70..76 through the landing pad; the host
  process and the loaded image stay usable (`tests/trap_isolation.rs`, 5 000 consecutive traps).

| status | meaning | reachable under `cap NONE` | test |
|---|---|---|---|
| 70 | contract failed / `loop_bound` exceeded | yes | `rul_fault_contract70`, `rul_fault_loop_bound70` |
| 71 | region index out of bounds | yes | `rul_fault_oob71` |
| 72 | integer division by zero, `i64::MIN / -1` | yes | `rul_fault_div72` |
| 73 | f64 → i64 cast NaN / out of range | yes | `rul_fault_cast73` |
| 74 | region grow on a caller-pinned buffer | yes | `rul_fault_grow74` |
| 75 | stack depth | **no** — recursion needs `cap DIVERGE`, refused by the loader | `faulty_diverge_recursion.rls` via the tooling path |
| 76 | indirect call index outside the table | yes | `rul_fault_indirect76` |
| < 0 | ABI argument error (null / bounds / overlap) | — | wrong ctx record length → -3 |

Fixtures: `rul-core/harness/fixtures/`.

## ABI

Types are byte-identical to Section 5d (`rul_slice_t`, `rul_slice_mut_t`, `rul_abi_result_t`)
and to `rul-core/abi/rustsale_core.h` in PR #137.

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
let rules = AiRulesPlugin::bundled(&image_dir)?;                  // v3 default words
let tenant = AiRulesPlugin::with_forbidden_words(&words, &dir)?;  // hot recompile
let intent = rules.classify("Shop ơi giá bao nhiêu?")?;            // IntentVerdict
let verdict = rules.decide(reply, &PolicyContext::v3_default(intent.intent, 0.95))?;
```

`CompiledPlugin::load` writes the image under a unique name, `dlopen`s it and unlinks it
immediately; nothing is left on disk. `unsafe` is confined to `src/plugin.rs` (crate lint
`unsafe_code = "deny"`, `#[allow]` only there); there is no `unwrap`/`expect`/`panic`/indexing
in library code (clippy deny).

Until #132 (PR #137) merges, the harness loads plugins with `libloading` directly. After it
merges this PR is rebased and: the loader moves onto `native/abi_bridge`; the RESERVED #134
block of `rustsale_core.h` is replaced by the two exports above (the placeholder
`rul_ai_eval_rule(int64_t amount_cents, int64_t priority)` does not match the v3 rules); the
JSON dispatcher `rustsale_ai_rule_eval` in `librustsale_core` stays a follow-up.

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
| assemble (`.rls` → `RulProgram`) | 170.1 µs | 195.7 µs | 306.8 µs |
| verify | 23.5 µs | 33.5 µs | 57.1 µs |
| codegen | 33.9 µs | 47.8 µs | 108.9 µs |
| **AOT = verify + codegen** | **57.6 µs** | **79.8 µs** | 150.1 µs |
| end-to-end (`.rls` text → ELF bytes) | 228.9 µs | 272.3 µs | 402.3 µs |
| load (write + `dlopen` + unlink) | 37.7 µs | 57.8 µs | 94.3 µs |
| `classify` call (host normalisation + ABI) | 78.3 µs | 96.8 µs | 177.5 µs |
| `decide` call (host normalisation + ABI) | 76.1 µs | 93.4 µs | 199.6 µs |

  Image size 12 880 bytes. `tests/aot_timing.rs` asserts AOT p50/p99 < 1 ms on every CI run
  (300 compiles, debug test profile with `rul` at opt-level 3: p50 108.7 µs, p99 205.0 µs).
  Per-call latency is dominated by the naive keyword scan (108 intent keywords × text length);
  a single-pass multi-pattern matcher is a possible follow-up if call volume needs it.
