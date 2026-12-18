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

## RS #462: client revision and connect errors

- WhatsApp retires old Web client revisions: a worker announcing a stale one is accepted through TLS/WS/Noise and then closed by the server (poll `-64`), so no QR appears. `WA_REV` in `wl/wa_domain_ops.wl` is the revision announced (read the live one from `data-btmanifest="<rev>_main"` on https://web.whatsapp.com/); `RUSTSALE_WA_CLIENT_REV=<digits>` overrides it without a rebuild.
- `whatsapp-login-error.error` is a Vietnamese sentence + raw code: `-62` DNS, `-60` TCP, `-61` TLS, `-64` before the first pair-device = server refused this client (update RSale), `-70`/`-1000` local config. `vendor/wa_ws.rul` differs from wa-rl in the three DNS returns (`-60` -> `-62`).
- `tools/wlc.ts` now writes non-ASCII `str` literals as UTF-8 (they were truncated to Latin-1).
