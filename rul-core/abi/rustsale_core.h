/*
 * rustsale_core.h - C-ABI contract of the RustSale v4 Rul core (librustsale_core.{so,dylib,dll}).
 *
 * Epic #131, issue #132. Wire format: Rul v1.2 Section 5d RLFX v1
 * (/home/arch/Project/rul/docs/rul_v1_1_v1_2_rfc.md, 2.2). The host is the NSH native module
 * (native/), which loads the library through native/abi_bridge (the only crate with `unsafe`).
 *
 * ===== Calling convention =====================================================================
 *  - Every export returns `rul_abi_result_t` by value (16 bytes: rax:rdx on SysV x86_64, x0:x1 on
 *    AAPCS64, hidden sret on Win64).
 *  - `status == 0`   the call ran. `bits` is the result: an i64 (or f64 bit pattern for `ret=f64`).
 *  - `status < 0`    ABI argument error, raised by the generated prologue before a single node of
 *                    Rul code runs (null descriptor, bad pointer, length out of bounds, overlap).
 *  - `status 70..76` the Rul function trapped. The landing pad unmapped its scratch regions,
 *                    restored the host registers and returned here: the host process is alive and
 *                    the library stays usable. `bits` is 0. Never retry the same input blindly.
 *  - Application errors are NOT ABI statuses. They come back with status 0 and a NEGATIVE i64 in
 *    `bits` from the RUSTSALE_E_* set below; a value >= 0 is success (usually a byte count).
 *
 * ===== Buffer ownership =======================================================================
 *  - The CALLER owns every buffer. Rul never allocates, grows, frees or unmaps caller memory
 *    (`CallerBufMut` is pinned-capacity; `CallerBufRo` is leased read-only).
 *  - `const rul_slice_t *in`   input, valid for the duration of the call only; Rul keeps no pointer.
 *  - `rul_slice_mut_t *out`    output, capacity = `out->byte_len`. The call returns the number of
 *                              bytes written. If the result does not fit it writes nothing and
 *                              returns RUSTSALE_E_OUT_TOO_SMALL; retry with a bigger buffer.
 *  - Each buffer is at most RUSTSALE_BUF_MAX bytes; `ptr` may be NULL only when `byte_len == 0`.
 *  - In and out buffers of one call MUST NOT overlap (status -4 otherwise).
 *  - Payloads are UTF-8 JSON unless an export says otherwise. Strings are not NUL-terminated.
 *
 * ===== Threading ==================================================================================
 *  - A loaded library is used from ONE thread at a time: the host serializes calls per handle
 *    (native/src/rul_core.rs holds the handle behind a Mutex). Re-entrancy is not supported.
 *
 * ===== Versioning =================================================================================
 *  - rustsale_core_abi_version() returns RUSTSALE_CORE_ABI_VERSION. Adding an export keeps the
 *    version; changing or removing one bumps it. The host refuses a library with another version.
 *
 * ===== Export status ==============================================================================
 *  Each declaration belongs to exactly one library. scripts/v4/check-abi-header.py compares this
 *  file with the headers `rul build --header` generates, in BOTH directions: a library export that
 *  is missing here fails the build, and so does a declaration here that its library does not
 *  export (or that another library exports instead).
 *
 *  IMPLEMENTED       librustsale_core (#132). Always declared. The shipped core exports nothing
 *                    else, and never a trap probe.
 *  TEST PROBES       librustsale_probe only (test-only, never shipped). Declared only when
 *                    RUSTSALE_ABI_TEST_PROBES is defined.
 *  AI RULE PLUGIN    exported by each hot-compiled AI rule plugin image (#134, ai_rules.rls), NOT by
 *                    librustsale_core. Declared only when RUSTSALE_ABI_AI_RULE_PLUGIN is defined.
 *  DB LIBRARY        librustsale_db (#133 A1, a separate `cap FFI` library that owns SQLite), NOT
 *                    librustsale_core. Declared only when RUSTSALE_ABI_DB_LIB is defined.
 *  RESERVED          Phase 1 contract owned by #133 (CRM DB, conversations). Declared only when
 *                    RUSTSALE_ABI_PHASE1_RESERVED is defined, so a host cannot link against an
 *                    export that the library does not have yet; no library may export one. #133
 *                    moves each one to IMPLEMENTED in the PR that builds it.
 */
#ifndef RUSTSALE_CORE_H
#define RUSTSALE_CORE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ---- Section 5d types: byte-identical to the header `rul build --header` generates ---------- */
#ifndef RUL_ABI_TYPES_DEFINED
#define RUL_ABI_TYPES_DEFINED

typedef struct rul_slice_t {
    const void *ptr;
    size_t      byte_len;
} rul_slice_t;

typedef struct rul_slice_mut_t {
    void   *ptr;
    size_t  byte_len;
} rul_slice_mut_t;

typedef struct rul_abi_result_t {
    int32_t  status;    /* 0 = OK, 70..76 = Rul ISA trap, <0 = ABI arg error */
    uint32_t reserved;  /* always 0 */
    uint64_t bits;      /* i64 or IEEE-754 f64 return bits (0 on void or status != 0) */
} rul_abi_result_t;

#define RUL_ABI_OK                  0
#define RUL_ABI_ERR_NULL_DESC       (-1)
#define RUL_ABI_ERR_BAD_PTR         (-2)
#define RUL_ABI_ERR_BOUNDS          (-3)
#define RUL_ABI_ERR_OVERLAP         (-4)

#define RUL_TRAP_CONTRACT_FAILED    70  /* AssertContract on NaN/Inf, failed contract */
#define RUL_TRAP_BOUNDS_OOB         71  /* RegionLoad/RegionStore/Gather index out of bounds */
#define RUL_TRAP_INT_DIV_ERR        72  /* x / 0, i64::MIN / -1 */
#define RUL_TRAP_CAST_ERR           73  /* f64 -> i64 NaN or out of range */
#define RUL_TRAP_REGION_OOM         74  /* internal region could not grow */
#define RUL_TRAP_STACK_OVERFLOW     75  /* call depth / stack budget exhausted */
#define RUL_TRAP_INDIRECT_CALL_OOB  76  /* CallIndirect index out of table */

#endif /* RUL_ABI_TYPES_DEFINED */

/* ---- RustSale constants ------------------------------------------------------------------- */
#define RUSTSALE_CORE_ABI_VERSION   1

/* Largest caller buffer, in bytes (the Rul `loop_bound` ceiling is 1,000,000). */
#define RUSTSALE_BUF_MAX            1000000

/* True when `status` is a fail-closed Rul trap (the call did not complete, the host is fine). */
#define RUSTSALE_STATUS_IS_TRAP(s)  ((s) >= RUL_TRAP_CONTRACT_FAILED && (s) <= RUL_TRAP_INDIRECT_CALL_OOB)

/* ---- Application errors: returned in `bits` as a negative i64 when status == 0 -------------- */
#define RUSTSALE_E_INVALID_REQUEST  (-100)  /* malformed JSON, unknown op, bad field */
#define RUSTSALE_E_NOT_FOUND        (-101)  /* row / conversation / rule does not exist */
#define RUSTSALE_E_OUT_TOO_SMALL    (-102)  /* result larger than out->byte_len; nothing written */
#define RUSTSALE_E_NOT_INITIALIZED  (-103)  /* db.open was not called / unknown handle */
#define RUSTSALE_E_UNSUPPORTED      (-104)  /* op not available in this build */
#define RUSTSALE_E_DB               (-105)  /* SQLite failure (busy, corrupt, constraint) */
#define RUSTSALE_E_REFUSED          (-106)  /* data dir refused (live app / v3 folder) */

/* =============================== IMPLEMENTED (issue #132) ==================================== */

/* Returns RUSTSALE_CORE_ABI_VERSION. */
rul_abi_result_t rustsale_core_abi_version(void);

/* Liveness probe: returns token * 2 + 1. */
rul_abi_result_t rustsale_core_ping(int64_t token);

/* Buffer round trip: copies min(in, out) bytes from `in` to `out` and returns the count. */
rul_abi_result_t rustsale_core_buf_echo(const rul_slice_t *in, rul_slice_mut_t *out);

#ifdef RUSTSALE_ABI_TEST_PROBES
/* ============== TEST PROBES: librustsale_probe only (test-only, never shipped) ================ */

/*
 * They exist so the host test suite can prove that every trap 70..76 raised by a real Rul export
 * comes back as a status and not as a dead process. The library needs `cap DIVERGE` (unbounded
 * recursion), which the CAP_NONE core must not declare, and it is never packaged with the app:
 * the shipped core exports no probe (Alice M3, PR #137).
 */
rul_abi_result_t rustsale_probe_trap_assert(double x);                         /* NaN / Inf -> 70 */
rul_abi_result_t rustsale_probe_trap_oob(const rul_slice_t *in, int64_t idx);  /* idx >= len -> 71 */
rul_abi_result_t rustsale_probe_trap_div(int64_t a, int64_t b);                /* b == 0 -> 72 */
rul_abi_result_t rustsale_probe_trap_cast(double x);                           /* NaN / 1e300 -> 73 */
rul_abi_result_t rustsale_probe_trap_region(int64_t n);                        /* n > 16 or n < 0 -> 74; 0..=16 returns */
rul_abi_result_t rustsale_probe_trap_stack(int64_t n);                         /* any n -> 75 */
rul_abi_result_t rustsale_probe_trap_indirect(int64_t idx);                    /* idx != 0 -> 76 (table 0 has one entry) */
#endif /* RUSTSALE_ABI_TEST_PROBES */

#ifdef RUSTSALE_ABI_AI_RULE_PLUGIN
/* ============ AI RULE PLUGIN (#134): exported by each AI rule image, not by the core ============ */

/*
 * An AI rule plugin is rul-core/src/ai_rules.rls rendered with one tenant's tables and
 * hot-compiled (`cap NONE`; the compiler refuses any other capability and any other signature for
 * these two symbols). The host never dlopens a plugin by path: abi_bridge::AiRulePlugin stages the
 * image in a sealed memfd (F_SEAL_WRITE|GROW|SHRINK|SEAL) and keeps that descriptor open until the
 * plugin is dropped, then calls these exports through its typed methods. A trap (70..76) fails
 * closed: the host answers with the v3 core and keeps running.
 *
 * Text buffers are UTF-8, at most 262,144 bytes each (status -3 above that).
 */

/*
 * v3 IntentClassifier::classify_heuristics over `text` (the message trimmed, lowercased and
 * without Vietnamese diacritics).
 * bits: intent code (0..5, v3 CustomerIntent order) | confidence percent (0..100) << 8 |
 * matched keyword entry << 16 (1-based, 0 = none); bits >> 32 is always 0.
 */
rul_abi_result_t rul_ai_classify_intent(const rul_slice_t *text);

/*
 * v3 PolicyGate::evaluate_proposed_reply. `lower`: the reply lowercased; `unaccented`: the same
 * text without Vietnamese diacritics. `ctx`: exactly 8 int64 (64 bytes; any other length is status -3):
 *   [0] intent code  [1] flags (1 review complaints, 2 review price quotes, 4 deal threshold set,
 *   8 deal value set)  [2] deal threshold VND  [3] deal value VND  [4] lead value VND
 *   [5] known products  [6] trimmed reply length  [7] reserved, 0.
 * bits: decision (0 approve, 1 review, 2 reject) | reason bits << 8 | forbidden-word mask << 32.
 */
rul_abi_result_t rul_ai_policy_decide(const rul_slice_t *lower, const rul_slice_t *unaccented,
                                      const rul_slice_t *ctx, double confidence,
                                      double min_confidence);
#endif /* RUSTSALE_ABI_AI_RULE_PLUGIN */

/* =============================== IMPLEMENTED (issue #133 part B, linked by #135) ================ */

/*
 * Conversation helpers (rul-core/src/conversations.rls, cap NONE, docs/v4/CONVERSATIONS.md).
 * `req` is JSON `{"op":..,"nowMs"?,"input":{..}}` (util) or `{"channel":..,..}` (normalize); `out` receives
 * UTF-8 JSON. Returns the bytes written, or a negative RUSTSALE_E_* code (status stays 0). A result larger
 * than `out` returns RUSTSALE_E_OUT_TOO_SMALL and writes nothing: the host retries once with a larger buffer.
 */
rul_abi_result_t rustsale_conv_util(const rul_slice_t *req, rul_slice_mut_t *out);
rul_abi_result_t rustsale_conv_normalize(const rul_slice_t *raw, rul_slice_mut_t *out);

#ifdef RUSTSALE_ABI_DB_LIB
/* ======================= IMPLEMENTED (issue #133 A1): librustsale_db ========================== */

/*
 * `librustsale_db.{so,dylib,dll}` is a separate `cap FFI` library (linked with stdlib json_tape):
 * it owns the SQLite connection through libsqlite3. Both exports take a JSON request and write the
 * JSON reply into `out`; the return value is the number of bytes written, or a negative
 * RUSTSALE_E_* code (nothing written). Ops are named `<module lowerCamel>.<command>`; the full list
 * is in docs/v4/rul-core-db.md.
 *
 * `rustsale_db_exec`:  db.open {path} -> {"ok":{"h":N}}   db.close {h}   db.info {h}
 * `rustsale_crm_exec`: leads.create/update/updateStatus/get/listAll/owners/page,
 *                      leads.validateCurrency, util.lower, util.likePattern
 * Every request after db.open carries `"h"`. One handle belongs to one loaded copy of the library
 * (the host keeps one private copy per pool member) and one call at a time.
 * Replaces the reserved rustsale_db_open / _close / _schema_version of the #132 draft.
 */
rul_abi_result_t rustsale_db_exec(const rul_slice_t *req, rul_slice_mut_t *out);
rul_abi_result_t rustsale_crm_exec(const rul_slice_t *req, rul_slice_mut_t *out);
#endif /* RUSTSALE_ABI_DB_LIB */

#ifdef RUSTSALE_ABI_PHASE1_RESERVED
/* ================== RESERVED: Phase 1 contract for #133 (CRM + conversations) ================= */

/* (db lifecycle and rustsale_crm_exec are implemented above: see librustsale_db.) */

/*
 * Conversation timeline page (database read). `rustsale_conv_normalize` is implemented above.
 *   filter:    `{"channels":["zalo","messenger"],"cursor":...,"limit":50}` -> timeline page JSON.
 */
rul_abi_result_t rustsale_conv_filter(const rul_slice_t *req, rul_slice_mut_t *out);

#endif /* RUSTSALE_ABI_PHASE1_RESERVED */

#ifdef __cplusplus
}
#endif

#endif /* RUSTSALE_CORE_H */
