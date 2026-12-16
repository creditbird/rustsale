# rul-core/wa — pure-Rul WhatsApp worker (RS #385 M4)

`rustsale-wa-worker` replaces the Rust `rustsale-engine` sidecar. 100% Rul: 0 `.rls`, 0 Rust.

| Path | What |
|---|---|
| `vendor/wa_{crypto,proto,noise,binary,signal,store,ws,pair}.rul` | verbatim wa-rl modules (M1 `54cf9df`, M2 `02cdbf3`, M3 `61e2f62`) |
| `wl/*.wl`, `tools/wlc.ts` | dev-only C-like source + generator (same as wa-rl); output is plain Compact `.rul` |
| `wa_db_bridge.rul` | rustsale.db bridge: WAL + `busy_timeout=5000` + `BEGIN IMMEDIATE`, **no schema creation**, capabilities patch, Gate 0 B1, NDJSON emit |
| `wa_domain_ops.rul`, `wa_worker_main.rul` | ops, supervisor, CLI (later M4a steps) |

`sqlite_stmt` has a single connection: `rustsale.db` and each `session_<key>.db` are opened one at a time.
Regenerate generated modules with `./regen.sh` (needs `bun`); `vendor/` is never regenerated here.
`wam.mem` worker scratch: `0x00400000..0x004FFFFF` (see `wl/wa_layout.wl`).
