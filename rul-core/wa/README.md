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
- Known limits at that time: sending was 1:1 to a single device. Fixed in RS #469 below.

## RS #469 — multi-device and group send, prekey top-up, retry keys
- **Multi-device 1:1**: a send first asks `usync` (device list) for the contact and the account owner's own user, fetches the missing prekey bundles in ONE batch IQ, then sends `<participants><to jid><enc/></to>...` with a `<device-identity>` on any `pkmsg`. The owner's other devices (the phone) get a `DeviceSentMessage` copy, so the sent message shows on the phone. A contact with one device and no other own device still uses the old direct `<enc>`.
- **Group send** (`@g.us`): group metadata (`w:g2`) gives the members (and `addressing_mode`), usync their devices. The worker creates its SenderKey once per group, sends the SKDM pairwise (`pkmsg`/`msg` in `<participants>`) to each device that has not got it yet, and the message itself as `<enc type="skmsg">`. A new device is added to the fan-out automatically.
- **Prekey top-up**: an `encrypt` notification with `<count value>` below 30 uploads a fresh batch of 30 one-time prekeys (not only once at login).
- **N2 retry receipt**: `<retry count>` grows per message id (max 5); from the 2nd retry it carries `<keys>` (type, identity, key, skey, device-identity).
- Limits: <= 128 DEVICES per send (members x their devices, so e.g. 40 members with 3 devices each already hit it; the job then fails with "too many devices"), stanza <= ~60 KB (a long text to very many devices fails with a clear error), device list cache 120 s, usync error/timeout falls back to the chat's own device, no retry-receipt handling for `skmsg`, broadcast and newsletter sending are not supported.

## RS #465 — diagnostic log (`<data-dir>/logs/wa-worker.log`)
The worker writes one text line per stage to `<data-dir>/logs/wa-worker.log` (0600; RSale's `app.log` is not touched). Source: `wl/wa_dlog.wl`.
`t=<epoch ms> ev=<stage> key=value ...`. Stages: `log_start`, `online`, `backoff`, `logged_out`, `stream_err`, `rx` (stanza tag from a fixed list + counter),
`skip` (why a message was not decrypted), `dec` (masked sender, group/peer/mine flags, enc count, ok/fail, record kind; on failure `ecode` = stage
11 no session, 12 session decrypt, 21..25 prekey message, 31..33 group, 1..3 enc/unpad; `edet` = module error code; `etype` 1 pkmsg / 2 msg / 3 skmsg),
`ingest` (`rc` 0 = stored, <0 = DB error), `ack`, `retry`, `hs_chunk` / `hs_err` / `hs_done` (HistorySync chunks, conversations, messages), `hb` (counters).
- **Never logged**: message text, push names, message ids, keys, blobs, phone numbers. Senders appear only as `<pn|lid|g|bc|nl|x>:***1234` (last 4 digits, only when the number has >= 8 digits).
- **Size limit**: `RUSTSALE_WA_LOG_MAX` bytes per file (default 2 MiB, clamped 4 KiB..8 MiB). At the limit the file is renamed to `wa-worker.log.1` (replacing the old one) and a new file starts: at most 2x the limit on disk.
- `RUSTSALE_WA_LOG_HB_MS` (default 300000, min 1000): interval of the `hb` counters line (`rx msg dec_ok dec_fail ingest_ok ingest_err retry hs_chunks dropped rotations phase`).
- A failing log write is dropped and counted (`dropped=`); the log never changes the worker's behaviour. Tests: `tests/wa_diag_log_rs465.test.ts`.

## RS #465 — linked-device name

The name the phone shows under *Linked devices* is `RSale` (DeviceProps.os in the registration ClientPayload, `S_RSALE` in `vendor/wa_pair.rul`, generated from `wa-rl/tools/wl/wa_pair.wl`). It was `RustSale` before 0.1.0-32. An account that is already linked keeps the old name on the phone until it is unlinked and re-linked (the name is only sent at registration). Test: `tests/wa_device_name_rsale.test.ts`.

## RS #465 — group list sync (`w:g2 participating`)

Before: a group reached RSale only through HistorySync (once, at pairing) or a live message, so a group with no stored message never appeared and a group first seen live kept the title "WhatsApp Group". whatsapp-rust asks the edge for every joined group (`wacore/src/iq/groups.rs` `build_participating_iq`); `wl/wa_grp.wl` does the same:
`<iq type="get" xmlns="w:g2" to="g.us"><participating/></iq>` → `<groups><group id subject>…` → one record per group (kind 6: conversation + title, `last_message_at` NULL until a message arrives; a real subject always replaces the stored title).
- When: `RUSTSALE_WA_GROUPS_WARMUP_MS` (default 20000) after every connect, then again after a live group message or a `w:gp2` change, never closer than `RUSTSALE_WA_GROUPS_GAP_MS` (default 1800000). `RUSTSALE_WA_GROUPS_SYNC=0` turns it off.
- Members: only with `RUSTSALE_WA_GROUPS_FULL=1` (`<participants/><description/>` added; kind 7 = phone-number members into `conversation_participants`, a LID member needs a phone mapping / `phone_number`). The default query is light on purpose: the rx tape is 64 KiB and an oversize answer drops the link. A query lost in flight twice in a row switches the sync off until restart.
- `<notification type="w:gp2"><subject subject=…/>` renames / creates the group at once; other `w:gp2` changes only hint a refresh.
- HistorySync: a named group conversation with 0 storable messages is stored too (kind 6). Direct chats without messages, `@broadcast` and `@newsletter` are still not created.
- Log: `ev=gs_list ok=1 n=<groups> full=<0|1>` and `ev=gs_err code=GS-E<code> …` (406/429/5xx = server error, 503 = link lost in flight, 408 = no answer in 30 s, 0 = unusable answer) with the sentence "Không lấy được danh sách nhóm WhatsApp (RS #465), sẽ thử lại sau". No subjects or JIDs are logged.
- Not done (deferred): app-state sync (contacts, mute/pin/archive), newsletters/channels (needs a DB `kind` migration), pushnames of contacts that have no identity yet, on-demand history. Tests: `tests/wa_groups_sync_rs465.test.ts`, `tests/wa_history_sync_e2e.test.ts`.
