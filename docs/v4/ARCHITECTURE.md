# RustSale v4 Architecture — pure NSH TSX app + Rul worker process + sidecars

**Repository:** `creditbird/rustsale` — base branch **`v4/main`**
**Decision:** owner, 11/12/2026, "Phương án 1". This replaces the earlier in-process model (TSX → Rust adapter `native/` → Rul `.so` loaded through RLFX); see §5 for what changed.
**Strict isolation rule:** never edit the v3 checkout or merge v4 work into `master` until the final QA parity cutover is approved.

## 1. Target topology

```text
+-----------------------------------------------------------------------------+
| 1. App: NSH TSX only (app/) — 0 lines of Rust                               |
|    app/nsh.json has NO "rust" key; nsh check / nsh test need no cargo       |
|    UI, routing (app/stores/coreRoute.ts), worker pool client (P2-1),        |
|    NSH APIs (Picker, Clipboard, fs/promises, nsh/updater); UI only (§3b)    |
|    build-time config from scripts/v4/build-config (W0-cfg)                  |
+------------------+--------------------------------------+-------------------+
                   | process.spawn, stdio NDJSON          | process.spawn, stdio NDJSON
                   | (WORKER_PROTOCOL.md)                 | + unsolicited {"event": …} lines
                   v                                      v
+-----------------------------------+   +-------------------------------------+
| 2. Rul core: rustsale-rul-worker  |   | 3. Sidecars (separate binaries,     |
|    (separate binary, child proc)  |   |    built and cached in their own CI |
|  - SQLite WAL CRM (1 writer +     |   |    job, never in the app job)       |
|    N readers), migrations         |   |  - engine sidecar (P2-8): Zalo 11,  |
|  - conversation normalizer,       |   |    WhatsApp 5 (whatsapp-rust),      |
|    channel filter, CAP_NONE AI    |   |    SMTP 2, scraper 8, xlsx import,  |
|    rule plugins                   |   |    Util.hardwareId (byte-identical) |
|  - ops from waves W1–W7           |   |  - cloak-runtime (scraper browser)  |
|  built with `rul` only            |   |  - closed parts: xlsx, image,       |
+-----------------------------------+   |    keyring stay here               |
                                        +-------------------------------------+

Reference only (deleted when parity is reached, not at the end of Phase 3):
  crates/rustsale-core  (178 .rs files, v3 core)   native/  (37 .rs files, NSH adapter)
```

The app talks to every backend part through a child process and newline-delimited JSON on stdio. Nothing is loaded into the NSH process with `dlopen`, so a crash or trap in the core cannot take the desktop app down; the client restarts the worker and reopens its handles (P2-1).

## 2. Parts and rules

1. **App (`app/`).** TSX only. Every call to a backend op goes through `routed()` in `app/stores/coreRoute.ts`: `RUL_PARITY` (shadow compare against v3) first, then `RUL_HANDLERS` (cut over). A file drops its `"rustsale/native"` import only when every function it uses has moved. Tests run with `nsh test --target tui` because headless `nsh test` has no `process` (P2-10).
2. **Rul core (`rustsale-rul-worker`).** One binary built from `rul-core/` with the `rul` toolchain only (no cargo). Protocol, limits and error codes: `docs/v4/WORKER_PROTOCOL.md` (lands with #161, not on `v4/main` yet). Limits: request ≤ 512 KiB, reply ≤ 1,000,000 B; list ops use cursors and large data goes by file path (P2-3); writes carry idempotency keys (P2-6). Spike numbers (#157): 0 mmap per call, 1.7–3k rps with 16 concurrent requests, ~5 ms per call from TSX.
3. **Sidecars.** Parts that are closed protocols or large native libraries stay in Rust, but as separate binaries with the same NDJSON protocol (decision D1 of the Phase 2 plan): the engine sidecar (#182, TSX side #183) and `sidecars/cloak-runtime`. Packaging per platform is #188. They are built in their own CI job and only when their own files change, so they never put Rust back into the app job. Porting an engine to Rul later is Phase 3, function by function.
4. **Build-time config (W0-cfg, done in #193).** The Supabase anon/publishable key guard that used to live in `native/build.rs` now lives in `scripts/v4/build-config` and runs before `nsh build` / `nsh package` ([`build-config.md`](build-config.md)).
5. **Reference code.** `crates/rustsale-core` and `native/` are kept only as the parity oracle (v3 behaviour) while the waves move. Each wave deletes its native functions and their tests in its cut-over PR (plan §1.1 step 4). Both trees are removed as soon as parity is reached; this does not wait for Phase 3.

## 3. State and isolation

1. **Isolated local data path.** The NSH app id is `com.rustsale.crm.v4` and `nsh.json` sets `"dataDir": "${homeDir}/.local/share/rustsale-v4"`, so storage, webview profile and license/keyring session never touch the v3 app (`com.rustsale.crm.v3`). A test pins this.
2. **Process boundary.** Synchronous commands (CRUD, search, filter, `CAP_NONE` AI rules) are worker requests. Long-lived connections (Zalo WebSocket, WhatsApp, scraper jobs, campaign senders) live in the engine sidecar and report through `{"event": …}` lines.
3. **Crash isolation.** A worker or sidecar that exits or traps returns `WORKER_EXITED` to pending calls; the client restarts it. A write rejected with `WORKER_EXITED` may have committed, which is why writes need idempotency keys (P2-6).

## 3a. Performance rules for the worker boundary (mandatory)

Every call to the worker or a sidecar is a process round trip (~5 ms from TSX in spike #157), so these rules hold for every PR:

1. **Large data goes by file path, never inline.** Images, attachments, CSV/xlsx export and import, media previews and any payload that can grow past a few KiB are written to a file in the app data/spool directory, and the NDJSON message carries only the path. No base64 of binary data in NDJSON requests or replies. (Hard limits: request ≤ 512 KiB, reply ≤ 1,000,000 B.)
2. **No N calls per render.** A screen or component must not call the worker once per row, item or field while rendering. Fetch what the screen needs with one call (or a fixed small number of calls) per render or user action.
3. **Use batched ops.** When the UI needs data for many ids (labels, counts, avatars, last message of each conversation), add or use a batched op that takes the list of ids and returns all results in one reply, with a cursor if the result can be large.
4. **Lists use cursors.** Every list op is paged; the client never asks for "all rows".

Performance gate (Alice QA, Toro supports, same dataset of ~10k conversations, v3 in-process vs v4 worker):

| Measure | Pass when |
| --- | --- |
| p50 / p99 of: conversation list, open one conversation, search, save a lead | p99 < 50 ms for each op |
| Cold start: app launch until the conversation list is visible | not more than 300 ms slower than v3 |

## 3b. Headless / server mode readiness (mandatory design rules)

Long-term goal (owner, 11/12): RustSale runs headless in a container on a server so AI agents can use it, and a web/mobile build runs from the same NSH TSX code. Server mode is **not** built in Phase 2, but no Phase 2 PR may close the road to it. Every PR, including #185 and #190, must follow these rules; review rejects a PR that breaks one.

1. **All business logic and all background work live in the Rul worker or a sidecar, never in TSX.** This covers keeping Zalo/Facebook/WhatsApp connections alive, receiving messages, scheduled posts, campaigns, scraping, license checks and payment polling. TSX only renders and sends commands. With the UI closed, the worker and sidecars can still do all of that work. UI-only timers (debounce, toasts, a clock label) are fine.
2. **The NDJSON command set does not depend on the transport.** The same command runs over stdio (desktop), HTTP/WebSocket (web/server) or MCP (agent); only the transport changes. In TSX, every call to the core goes through one client module (today `routed()` in `app/stores/coreRoute.ts`, see §2 item 1); once Phase 2 ends, no screen or store talks to a worker, a sidecar or `"rustsale/native"` directly. The command set is versioned, has a schema, and each command works without a UI.
3. **No GUI/OS dependency in the core.** Secrets and channel sessions go through one `SecretStore` interface: OS keyring on desktop, environment variables or a file in a mounted volume on a server (#229, see [secret-store.md](secret-store.md)). Data paths (SQLite, media, spool, logs) are set by a parameter or environment variable (`RUSTSALE_DATA_DIR`), never derived from a desktop-only location.
4. **Channel login by QR returns the QR as data.** The login command or its event returns the raw QR content string, not only a picture drawn by the UI, so a person can scan it remotely; any client (desktop, web, agent) renders the image itself. No base64 image goes over the boundary (§3a rule 1).
5. **Side-effect commands are a separate group from read-only commands.** Commands that act on the outside world (send a message, post, delete, start a campaign, pay) are tagged as a separate group from read-only ones in the protocol schema, so an agent can later be granted read access without send access.

### Later rollout (not now)

- `rustsale-rul-worker --serve` opens HTTP/WebSocket with a bearer token and speaks the same commands.
- A thin MCP layer maps each tool to one command and keeps the read / side-effect grouping as permission scopes.
- A container image (Podman Quadlet) with its own data volume and secrets from env/file.
- Rate limits on outgoing sends to avoid Zalo account locks.
- An audit log of every side-effect command (who, when, what, result).

### Known gaps on `v4/main` (79cbfab)

| Rule | Where | Tracked in |
| --- | --- | --- |
| 1 | ~~`app/stores/license.ts`: Supabase auth, payment order and payment polling (`setInterval`) run in TSX~~ cut over to the engine's `license.*` ops (`licenseEngine.ts` behind `EngineClient`); no `fetch`, no `setInterval`, no `*.supabase.co` grant | #230 |
| 1 | ~~NET-1 (#186, merged via #213) ships Facebook account/pages checks and the country loader via TSX `fetch`~~ cut over to the engine's `facebook.discoverPages`, `facebook.saveAccount` and `catalog.loadCountry` (`app/stores/netEngine.ts`); `netGuard.ts`, `facebookNet.ts`, `countryDownload.ts`, `netDefaults.ts` and the Facebook/GeoNames grants are deleted | #232 |
| 1 | Background services (Zalo/WhatsApp listeners, schedulers, local API) start inside the app process via `Host.start` → `rustsale-core` | #182, #183 (engine sidecar) |
| 2 | 25 non-test `.ts`/`.tsx` files under `app/` (16 of them `.tsx`) still import `"rustsale/native"` | #190 grep guard, waves W1–W7 |
| 3 | ~~Facebook token vault keeps its master key only in the OS keyring~~ done in #229: the key goes through `SecretStore` (keyring/env/file). License session still sits in TSX `Storage` | #230 |
| 4 | Partly met: Zalo QR arrives in the `zalo-qr-code` event and the WhatsApp QR is a PNG data URL from native `ConversationNetwork.whatsappQrImage` (`native/src/qr.rs`); both are base64 images, against §3a rule 1. Both must become worker/sidecar events carrying the raw QR string | #182, #183 |
| 5 | Not yet in the protocol schema | `docs/v4/WORKER_PROTOCOL.md` (lands with #161) |

## 4. Migration path

| Step | What | Issues |
| --- | --- | --- |
| Phase 1 (done or closing) | Rul db (SQLite WAL), conversation normalizer, AI rules, parity harness | #133, #135, #136, #152 |
| Phase 2 | Worker (#157/#161), pool client, waves W1–W7, NSH-class and GAP functions, engine sidecar, packaging, CI without Rust in the app job | tracking #192 (#165–#191) |
| **FINAL of Phase 2** | Remove `"rust": "../native"` from `app/nsh.json` and delete `native/` | **#190** |
| Parity reached | Delete `crates/rustsale-core` and the v3-only CI gates from `v4/main` | follow-up of #190 |
| Phase 3 | Port the engines from the sidecar to Rul where the Rul generator allows it | later |

The exact conditions for #190 are §3.2 of [`phase2-tsx-migration-plan.md`](phase2-tsx-migration-plan.md). CI changes along this path: [`ci-gates.md`](ci-gates.md) §6.

## 5. What changed from the earlier model

- **Removed:** the in-process Rust adapter (`native/`, `#[native_module("rustsale/native")]`), `abi_bridge` `dlopen` of `librustsale_core.so`, and the RLFX direct C-ABI call path from TSX. `RulCore.load` goes away with them.
- **Removed:** "remove `crates/rustsale-core` in Phase 3". It is now removed when parity is reached.
- **Kept:** the Rul core itself (same `.rls` sources, same fixtures), the v3 parity oracle, the isolated data dir, and the closed-protocol parts in Rust (now in sidecars instead of an FFI driver inside the app).
- Older docs that still describe the in-process path — [`rul-core-abi.md`](rul-core-abi.md), the RLFX parts of [`AI_RULE_PLUGINS.md`](AI_RULE_PLUGINS.md) — describe Phase 1 code that stays only until #190.

## 6. Toolchain references

- `rul` (`v1.2.x`) and `rul-mcp`; stdlib modules used: `sqlite`, `slab`, `json_tape`, `vec`, `string`, `hashmap`, `io`.
- Rul toolchain bugs found here are reported to `rul-lang/rul` and linked from the matching RS issue.
- Heavy builds and tests for this repo run on GitHub Actions (`heavy-check.yml`), not on the shared dev machine.
