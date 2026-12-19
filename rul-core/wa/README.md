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

## RS #465 — LID-addressed accounts (current phones)

- The paired account has a phone JID (`<pn>@s.whatsapp.net`) **and** a LID (`<lid>@lid`). Current phones send the `category="peer"`
  HistorySync notification from the account's own LID, so the worker keeps `SUP_LID` (parsed from the PairResult `lid`, restored on boot)
  and accepts either user as "my phone".
- Live stanzas whose `from`/`participant` is a `@lid` carry `sender_pn`/`participant_pn`: the stored conversation/sender key is the phone JID
  (same key HistorySync uses), the Signal address / receipt target stays the LID.
- A non-peer stanza sent by an own device (phone replying) is stored as an outbound message of the conversation named by `recipient`
  (`recipient_pn` when the recipient is a LID); self-chat/broadcast/newsletter recipients are skipped; our own push name never renames a contact.
- Tests: `tests/wa_history_sync_e2e.test.ts` (peer LID, restart) and `tests/wa_live_lid_rs465.test.ts`.

## RS #467 — second WhatsApp audit

- `<notification>` stanzas are acked (`class="notification"`, same `type`/`participant`); before, the server kept resending them.
- A message whose `<enc>` cannot be decrypted gets a retry receipt (`<receipt type="retry"><retry count="1" id t v="1" error="0"/><registration>…</registration></receipt>`) instead of a normal receipt, so the sender re-encrypts it. Nothing is stored for it.
- N3: a message from the account's own `<pn>:<device>@hosted` (or `@c.us` / `@s.whatsapp.net`) device is the user's own outbound message (compared with the phone number); `@lid` is compared with the account's LID. No `@hosted` conversation is created.
- `RUSTSALE_WA_CLIENT_REV` is honoured only in `1000000000..4294967295`; anything else (`999`, `99999999999`, `12ab`) falls back to the built-in revision. Test: `tests/wa_client_rev_rs467.test.ts`.
- The connect error `-62` (DNS) is only produced by a real DNS failure (the test env host must be loopback), so it has no deterministic test.
- App: the worker's English login/send errors (`pairing was rejected`, `message rejected by server`, `logged_out`, …) are shown in Vietnamese (`app/stores/channelAccountStatus.ts`, `localizeSendError` in the failed-message tooltip). Test: `app/MolIssue467WhatsAppErrors.test.ts`.
- Known limits (unchanged, documented in `wl/wa_outbox.wl`): sending is 1:1 to a single device (no usync / multi-device fan-out, no own-phone copy, no group/SenderKey send).
