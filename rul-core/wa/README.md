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

## Client revision & connect diagnostics (RS #462)
The WhatsApp Web client revision announced in the Noise ClientPayload (`2.3000.<rev>`) is set by `wa_domain_ops.wl` (`WA_REV`, override with `RUSTSALE_WA_CLIENT_REV`).
WhatsApp retires old revisions: a stale one makes the server close the socket right after the handshake (worker `-64`, no QR). Keep `WA_REV` near the live `client_revision` in `https://web.whatsapp.com/sw.js`.
Connect failures map to one Vietnamese reason each plus the raw code: `-62` DNS, `-60` TCP, `-61` TLS/WebSocket upgrade, `-64` peer closed (before pair-device = rejected client), `-70`/`-1000` bad local config.
