# rul-core/wa — pure-Rul WhatsApp worker (RS #385 M4)

`rsale-wa-worker` replaces the Rust `rsale-engine` sidecar. 100% Rul: 0 `.rls`, 0 Rust.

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
- Members: only with `RUSTSALE_WA_GROUPS_FULL=1` (`<participants/><description/>` added; kind 7 = phone-number members into `conversation_participants`, a LID member needs a phone mapping / `phone_number`). The default query stays light (smaller answer). A FULL query lost in flight (link dropped before the answer, or no answer in 30 s) turns members off until the next worker start (`GS_NOFULL`; a successful light query never turns them back on) and the list is retried light; a light query lost twice in a row switches the sync off until restart.
- `<notification type="w:gp2"><subject subject=…/>` renames / creates the group at once; other `w:gp2` changes only hint a refresh.
- HistorySync: a named group conversation with 0 storable messages is stored too (kind 6). Direct chats without messages, `@broadcast` and `@newsletter` are still not created.
- Log: `ev=gs_list ok=1 n=<groups> full=<0|1>` and `ev=gs_err code=GS-E<code> …` (406/429/5xx = server error, 503 = link lost in flight, 408 = no answer in 30 s, 413 = answer bigger than the receive caps and dropped with the link kept, 0 = unusable answer) with the sentence "Không lấy được danh sách nhóm WhatsApp (RS #465), sẽ thử lại sau". No subjects or JIDs are logged.
- Not done (deferred): app-state sync phases 2-3 (IQ `w:sync:app:state`, applying contacts / mute / pin / archive; phase 1 = key shares + MAC + LTHash is RS #479 below), newsletters/channels (done in RS #478 below), on-demand history (pushnames of numbers without an identity: done in RS #480). Tests: `tests/wa_groups_sync_rs465.test.ts`, `tests/wa_history_sync_e2e.test.ts`.

### RS #465 round 2 — big frames, members off after a lost FULL query, limits
- **Receive caps** (before: the 256 KiB frame buffer / 128 KiB plaintext+inflate / 64 KiB tape of `vendor/wa_ws.rul`; a `participating` answer of ~30 KB+ decoded to a tape > 64 KiB, `wb_decode` failed and the link dropped, 0 groups saved). Now the worker calls `ws_set_big(RX_BIG 0x800000, tape 4 MiB, buf 2 MiB)`: a frame that does not fit the arena buffers is redone in an **on-demand** window (mem is grown only when such a frame arrives; idle RSS unchanged, measured 20.9 MB both): **wire frame (Noise) 2 MiB, plaintext 2 MiB, zlib output 2 MiB, WABinary tape 4 MiB**. The window overlays the media plaintext zone (`MB_PLAIN`), transient: the tape is consumed before `ob_tick` can touch media. Upstream has 16 MiB (`wacore-noise-0.7.0/src/framing.rs:6,73` `FRAME_MAX_SIZE = 1 << 24`; `wacore-binary-0.7.0/src/util.rs:6-10`, wa-rl `wa_binary.wl:33` MAX_UNPACK 16 MiB); 2 MiB is ~60x the largest real answer (~500 KB for ~1000 groups) and keeps worker memory bounded.
- **Over the cap**: a Noise frame > 2 MiB that is a lone WS message is skipped undecrypted (rx cipher counter advanced), one that decrypts but inflates > 2 MiB / decodes > 4 MiB / is malformed is dropped after decrypt; either way the **link is kept**, `frame_drop code=WS-E413 err=<wa error> len=<bytes> n=<count>` is logged (Vietnamese sentence), an answer to the group query in flight is accounted as `GS-E413` ("Danh sách nhóm WhatsApp trả về quá lớn…", full query -> members off, retry light after 60 s; light -> stops asking until restart: no reconnect loop). A WS message that is not a single Noise frame and exceeds 256 KiB (WA does not do this) stays fatal as before; fragmented WS messages are still capped at 128 KiB.
- **Vendor patch**: `vendor/wa_ws.rul` is regenerated from wa-rl `tools/wl/wa_ws.wl` @ e98ae2f plus `vendor/wa_ws.rs481.patch` (one file, #465 + #481) (new exports `ws_set_big`, `ws_tape_off`, `ws_drop_take`, `ws_drop_err`, `ws_drop_len`; `try_pop_node` loop; DNS `-62` delta kept). To be upstreamed to wa-rl.
- N1: group subject up to 400 bytes (was cut shorter). N2: only ids ending `@g.us` are stored as groups. N4 (`<communities>`) is a separate issue.
- Tests (`tests/wa_groups_sync_rs465.test.ts`, "round 2"): a truly oversize `participating` packet from the mock edge — ~40 KB (520 groups, plain and zlib), ~500 KB (1000 whatsapp-rust-style groups, plain and zlib), over the cap (zlib bomb and > 2 MiB wire: GS-E413 + WS-E413, 1 request, link kept, 0 groups, live message still ingested), B2, N1/N2.

### RS #481 — rx hardening after #477 (QA N1 / N2 / N5)
- **N1 (group answer + unrelated oversize frame)**: a dropped oversize frame no longer ends a pending group request at once. `gs_dropped` only marks `GS_LOST` and shortens the deadline to at most 10 s; the real answer, if it comes, is processed as usual, otherwise `gs_guard` ends the request like before (GS-E413, full -> `GS_NOFULL`, light -> `GS_BAD=2`). A genuinely oversize answer therefore logs GS-E413 ~10 s later than before. State `GS_LOST` `0x007E3080`.
- **N5 (frame cut over several WS messages / fragments)**: `vendor/wa_ws.rul` (patch `wa_ws.rs481.patch`) treats the Noise data of every WS binary message/fragment as one byte stream (`ws_feed`): a frame that does not fit `A_NF_RX` is collected in the big window (up to `ws_set_big` bufcap, 2 MiB) across any number of messages/fragments; a bigger one is skipped without decrypt (rx counter advanced) while its bytes are discarded. The 128 KiB fragment reassembly buffer is gone. Known limits: two oversize frames back-to-back inside one WS message are fatal; a frame <= 256 KiB followed by more trailing bytes than the arena buffer still returns TOO_BIG as before.
- **N2 (RSS after a big frame)**: Rul has no shrink opcode, so after the frame the window is released with `madvise(MADV_DONTNEED)` (`c_madvise`, libc FFI) at the next `ws_poll_step`; the pages come back zero-filled and are re-touched only by the next big frame. Measured (2000 groups, 1.07 MB on the wire): idle 20.8 MB -> after 24.5 MB (was +13.8 MB, +34.5 MB total).
- **Client revision**: built-in `WA_REV` 1060065557 (was 1059899371). Without `RUSTSALE_WA_CLIENT_REV` (#467, wins) the worker reads the revision from `https://web.whatsapp.com/sw.js` (`client_revision\":N` inside the service-worker script, same source as whatsapp-rust 0.7.0 `src/version.rs`). It must be `/sw.js`: `/` answers 302 -> `/login/` to a plain HTTP/1.1 client and neither has the number (QA of PR #504, B1). The request is HTTP/1.0 so the answer is never chunked. One GET, 5 s budget, <= 256 KiB, cached 6 h (failure: retry after 10 min), used only if it is newer than the built-in one and a uint32 in 1000000000..4294967295; no redirects are followed; any failure keeps the built-in value and logs `ev=wa_rev ok=0 n=<code>` (-1 mem, -2 target, -4 connect/TLS, -5 send, -6 no data, -7 HTTP status, -8 bad value). `RUSTSALE_WA_REV_FETCH=0` turns it off; with a loopback test edge (`RUSTSALE_WA_WS_HOST`) nothing is fetched unless `RUSTSALE_WA_REV_URL` (loopback http) is set. It runs in `ep_setup` (login / pairing), so a slow page delays a connect attempt by <= 5 s (plus DNS, which has no own timeout) once per 6 h. Checked live on 20/12/2026: `/sw.js` over HTTP/1.0 gives 200 with `client_revision` 1060065557.
- Tests: `tests/wa_rx_hardening_rs481.test.ts` (13 tests; the mock page is the real `/sw.js` shape and `/` answers 302 like the real site; red on the PR #477 binary: 6 of the 7 rx tests and the revision tests that need a fetch).

## RS #480 — push names of non-contacts, `<communities>` in the group list
- **Communities**: the `participating` answer may carry `<communities><community id subject/></communities>` next to `<groups>` (wacore `GroupParticipatingIq` reads both). Both are stored as groups (kind 6, same subject rules, same 2000-group cap per answer, one transaction); an answer with only `<communities>` (no `<groups>`) is a success. Subgroups of a community are ordinary `<group>` entries. Members of a community parent are read the same way as group members (only with `RUSTSALE_WA_GROUPS_FULL=1`).
- **Push names**: a HistorySync PUSH_NAME of a number that has no identity yet used to be dropped (QI_PN only fills an existing, unnamed identity). Now every PUSH_NAME with a phone number is also kept in the side table `whatsapp_pushnames (channel_account_id, external_id, name, updated_at)` (created with `IF NOT EXISTS` at the start of every ingest; no migration, no contact / conversation / lead / identity row is created, so the address book is not polluted). The table is written by history PUSH_NAME (QI_PN) and by the live `notify` of a message (QI_A), so it follows the newest name; names starting with `+` are not stored. It is read ONLY while the number has no real name: a message without `notify` (QI_A) takes the stored name when the number has no identity or its identity / direct-conversation name is a placeholder (`+…`, `Unknown (…)`, empty, = number), and a new group member row (kind 7, QI_GP) takes it instead of `+<phone>`. A `notify` on a message still wins; an identity or title that already has a real name is never overwritten, neither by a message without notify nor by an older history push name (PR #505 QA B1).
- Not done: a PUSH_NAME of a LID-only number without a phone mapping (the history entry is skipped as before, `RC_PHONE = 0`); the table is not purged (one small row per number that ever sent a push name, bounded by the contacts the phone knows).
- Tests: `tests/wa_pushname_communities_rs480.test.ts` (5 tests incl. the "existing name / newer notify survives" cases; against the PR #477 / master worker 5 of 5 fail: the community subjects never arrive, an only-community answer logs an error, the push name of a stranger is lost).

## RS #479 phase 1 — app-state sync: key shares, MACs, LTHash (nothing is applied to the CRM DB)

Code: `wl/wa_astate.wl` (pure crypto + parsing), `wl/wa_astate_ks.wl` (key-share intake, worker only), `wl/wa_astate_harness.wl` (tests only, not in the worker). Refs #479.

- **Key shares.** The phone sends `ProtocolMessage{type=6 APP_STATE_SYNC_KEY_SHARE}`; every `AppStateSyncKey` (id 1..32 B, key data exactly 32 B) goes into the existing session-DB table `wa_app_state_keys` (no migration). A key outside those sizes is dropped and counted (`bad`).
- **Own-device gate.** A share is stored only from an own device: a `category="peer"` stanza from the account's own JID, or a 1:1 stanza the phone sent (`AS_OWN`, set before the decrypt loop of a stanza and reset right after it). A stranger, a group message and a message inside a HistorySync blob never store a key (whatsmeow demands `IsFromMe` too).
- **First wins.** A known key id with other bytes is kept as it is and counted as `conflict`; the same bytes again are a no-op.
- **Logs.** `ev=as_keys n=<keys in the share, -1 = rejected> ok= conflict= bad=`: counts only, never key ids or bytes.
- **Algorithms** (whatsmeow `appstate/hash.go`, `keys.go`, `lthash.go`; whatsapp-rust `generate_patch_mac`): key expansion `HKDF-SHA256(keyData, no salt, "WhatsApp Mutation Keys", 160 B)` = index / valueEnc / valueMAC / snapshotMAC / patchMAC keys; value MAC `HMAC-SHA512(valueMAC, [op+1] || keyId || iv||ciphertext || BE64(len(keyId)+1))[:32]` (there is no `hmac_sha512` in `wa_crypto`, it is built from `sha512`); index MAC `HMAC-SHA256`; snapshot MAC over `ltHash128 || BE64(version) || name`; patch MAC over `snapshotMAC || value-MAC tails || BE64(version) || name`, where the tail follows WA Web `slice(len-32)` (`as_mac_tail_len`: 32 if len >= 32, `min(len, 32-len)` below, 0 for an empty blob); LTHash = 64 little-endian u16 words, each item expanded with `HKDF-SHA256(item, nil, "WhatsApp Patch Integrity", 128 B)`, subtract-then-add mod 2^16.
- **wlc limit.** A function takes at most 4 parameters, so the MAC functions take spans and read the key block / scratch from a context (`as_use`; results sit at the start of the scratch span). Memory window `0x007EC000..0x007EFFFF` in `wl/wa_layout.wl`.
- **Tests.** `tests/wa_astate_rs479.test.ts` (24 known-answer tests: Go reference vectors from `tests/fixtures/gen_appstate_vectors.go` = a copy of the whatsmeow pure functions, the five whatsapp-rust patch-MAC vectors, node:crypto for HMAC-SHA512 / HKDF) and `tests/wa_astate_e2e_rs479.test.ts` (5 tests on the mock edge: own device stores, duplicate / conflict / malformed, stranger and group rejected, gate reset, CRM tables unchanged).
- **Not done (phases 2-3).** Fetching snapshots / patches, decrypting mutations, verifying MACs against a live collection, applying contact / mute / pin / archive. The keys are stored but unused until then.

## RS #478 — newsletter / channel messages are stored (WA worker part)

- **What.** `@newsletter` messages are no longer dropped. A channel becomes a `channel_conversations` row with `kind='newsletter'` (the #516 migration), title = the channel name from HistorySync or the placeholder `WhatsApp Channel` (a placeholder never overwrites a real title). Inbound only, text and media; other kinds are skipped with a counter.
- **Record.** `RC_GRP = 2` (0 direct, 1 group, 2 channel) reuses the `wa_in.grp` column. SQL: `CASE grp WHEN 1 THEN 'group' WHEN 2 THEN 'newsletter' ELSE 'direct' END`. A channel is not a person: no `channel_identities` row is created and `sender_identity_id` stays NULL.
- **Live.** `wa_msg.wl::node_newsletter`: the stanza is `<message from="…@newsletter" id t server_id><plaintext>Message proto</plaintext><views_count/></message>`, not encrypted, so no Signal session is opened (`sess_open` is not called, `G_HIST=1` so a stray SKDM is not stored). `provider_message_id` = the `id` attribute. A receipt is still sent. `status@broadcast` is still skipped.
- **History.** `wa_hist.wl`: only `@broadcast` is dropped; `@newsletter` conversations get `isg = 2`. A channel with 0 storable messages is still NOT created (only named groups are, #465).
- **Old schema.** If the DB predates the `'newsletter'` CHECK, the INSERT fails; `db_ingest_msg` then checks `sqlite_master` and returns `NLS_RC (-90)` instead of an error, so the worker neither crashes nor rolls back the history batch. The message is skipped and the log gets `ev=nl_skip n=<count>` (only when the count is 1 or a multiple of 100; no JID, no content). Any other SQL error on a channel is still an error.
- **Tests.** `tests/wa_history_sync_e2e.test.ts` "RS #478 (1/3 … 3/3)": live channel message (+ idempotent, no identity, `status@broadcast` skipped), channel in HistorySync (name, 2 messages, empty channel not created), old schema (CHECK downgraded; nothing stored, one count-only log line, worker alive, 1:1 and group still ingested). Mock edge only: no real WhatsApp session was used.
- **Not verified on a real account.** The real stanza shape (`<plaintext>`), the use of the `id` attribute as the message id, and the `<views_count>` ignore are taken from the public protocol notes, not from a live capture. Reactions in channels and `reaction` counters are not handled.
- **Filtering archived channels in the inbox** (PR B in `rsale_worker.rul`) comes after #517.
