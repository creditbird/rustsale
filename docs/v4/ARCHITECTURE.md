# RustSale v4 Architecture — NSH TSX + Verified Rul v1.2 GA Core

**Workspace:** `/home/arch/Project/test/RustSale_v4`  
**Repository:** `creditbird/rustsale` — base branch **`v4/main`**  
**Strict Isolation Rule:** NEVER edit `/home/arch/Project/test/RustSale_v3` or merge v4 work into `master` until final QA parity cutover is approved.

## 1. 3-Layer Target Topology

```text
+-----------------------------------------------------------------------------+
| 1. UI Layer: NSH TSX (app/, ~20.6k LOC kept & refined from v3)              |
|    - OpenMausBot-aligned native GTK4/GPUI/macOS/Windows desktop UI          |
+--------------------------------------+--------------------------------------+
                                       | #[native_module("rustsale/native")]
                                       v
+-----------------------------------------------------------------------------+
| 2. Thin Native Rust Adapter (native/, ~1-2k LOC, #![forbid(unsafe_code)])   |
|    - NSH module glue + abi_bridge (dlopen/LoadLibraryW RAII wrapper)        |
|    - Zero business logic; passes bounded buffers (rul_slice_t/mut_t)        |
+--------------------------------------+--------------------------------------+
                                       | Direct in-process C-ABI (< 15 ns)
                                       | Section 5d RLFX (.so / .dylib / .dll)
                                       v
+-----------------------------------------------------------------------------+
| 3. Verified Rul v1.2 GA Core (rul-core/, ~85% of backend)                   |
|    - SQLite WAL CRM Repository + Migrations (stdlib/sqlite.rls, RLFF v2)    |
|    - Multi-channel Conversation Filter & Normalizer (stdlib/slab, json_tape)|
|    - Hot-compiled CAP_NONE Customer AI Rule Plugins (< 1 ms AOT, guaranteed |
|      termination, fail-closed trap isolation status 70..76)                 |
|    - Background Network Engine (TaskSpawn + epoll/kqueue/WSAPoll +          |
|      stdlib/tls.rls + http_client.rls + ws_frame.rls): Zalo, CDP Scraper,   |
|      Campaign & Facebook Scheduler                                          |
+--------------------------------------+--------------------------------------+
                                       | Section 5c RLFF v2 (worker_safe=true)
                                       v
+-----------------------------------------------------------------------------+
| 4. Thin Closed-Protocol & Media FFI Driver (~10% outer shell)               |
|    - whatsapp-rust (Signal Double Ratchet / Noise E2EE)                     |
|    - calamine (.xlsx), image (JPEG/PNG/WebP), keyring (OS Keychain)         |
+-----------------------------------------------------------------------------+
```

## 2. State & Isolation Rules

1. **Isolated Local Data Path:** During development and QA, `RustSale_v4` MUST use an isolated local app data directory (`rustsale-v4`) so it never mutates or locks the live `RustSale_v3` SQLite database. The NSH app id is `com.rustsale.crm.v4` and `nsh.json` sets `"dataDir": "${homeDir}/.local/share/rustsale-v4/nsh"`, so NSH `Storage`, the webview profile and the license/keyring session are separate from the v3 prod app (`com.rustsale.crm.v3`). A test pins this.
2. **Boundary State Model (`Section 5d RLFX`):**
   - Synchronous commands (CRUD, search, multi-channel filter, `CAP_NONE` AI rule execution) execute via direct C-ABI calls with durable state in SQLite WAL or caller-owned `CallerBufMut` buffers.
   - Long-lived connections (Zalo WebSocket, CDP Scraper, Facebook/Campaign schedulers) run inside a dedicated Rul background worker engine (`TaskSpawn` + `epoll`/`kqueue`/`WSAPoll`) communicating with the NSH host via ring buffer / local IPC.
3. **Zero Host Crash Guarantee:** Every `RLFX` export returns `rul_abi_result_t { status, reserved, bits }`. Runtime traps (`70..76`) MUST return via the landing pad without terminating the NSH desktop process.
4. **Rul v1.2 Toolchain References:**
   - Binary: `rul` (`v1.2.0`) & `rul-mcp` in `~/.cargo/bin`
   - Stdlib: `/home/arch/Project/rul/stdlib/{slab,json_tape,http_client,ws_frame,tls,sqlite,vec,string,hashmap,io}.rls`
   - Spec & ISA Card: `/home/arch/Project/rul/docs/rul_v1_1_v1_2_rfc.md`, `/home/arch/Project/rul/docs/rul_isa_card_v1.md`
   - Reference Desktop Host & `abi_bridge`: `/home/arch/Project/rul/examples/desktop_host/`
5. **ABI contract, bridge and build:** [`rul-core-abi.md`](rul-core-abi.md) (header `rul-core/abi/rustsale_core.h`, `native/abi_bridge`, `scripts/v4/build-rul-core.sh`).
6. **AI Rule plugins (#134):** `rul-core/src/ai_rules.rls` ports the v3 intent heuristics and reply policy gate to a hot-compiled `CAP_NONE` plugin (in-process assemble + verify + AOT, p50/p99 < 1 ms). ABI, record layout, trap table and parity scope: [`AI_RULE_PLUGINS.md`](AI_RULE_PLUGINS.md).
7. **CI gates & shared local build cache (#156):** [`ci-gates.md`](ci-gates.md) (`.github/workflows/nsh-v3-gates.yml`, `scripts/v4/ci-rust-mtimes.py`, `scripts/v4/cargo-env.sh`).

## 3. Phased Strangler-Fig Migration Plan

- **Phase 1 (Core Bridge + CRM SQLite + Multi-Channel Normalizer + `CAP_NONE` AI Rules):**
  - Keep the full NSH app runnable from Day 1; verify 1:1 parity against `rustsale-core` before unplugging each migrated command.
  - Multi-channel normalizer (#133 part B, implemented): `rul-core/src/conversations.rls` (`cap NONE`, stdlib `json_tape`) exports `rustsale_conv_normalize` (Zalo / WhatsApp / Messenger → unified messages) and `rustsale_conv_util` (phone / E.164 / JID helpers, MIME + reaction, Channel parse, channel-set filter); 23/23 golden fixtures. #135 links both into `librustsale_core` and exposes them to TSX (`RulCore.convUtil/convNormalize`); the UI route table `RUL_PARITY` stays empty until DB-backed commands (#133 part A) exist, so the Conversation/Contacts screens still run on the legacy core (see `rul-core-abi.md` §7). See [`CONVERSATIONS.md`](CONVERSATIONS.md).
- **Phase 2 (Pure-TSX app + Rul stdio worker; Network & Automation Engine on Rul `TaskSpawn` + `tls.rls` + `ws_frame.rls`):**
  - Replace the in-process native module with the `rustsale-rul-worker` boundary (§4, draft from spike #157) and drop `"rust"` from `app/nsh.json`.
  - Migrate Zalo (`zca`), Google Maps CDP Scraper, Campaign & Facebook Scheduler into the Rul background engine.
- **Phase 3 (Closed-Protocol FFI Driver + Remove `crates/rustsale-core` + Cross-OS Packaging):**
  - Wrap `whatsapp-rust`, `calamine`, `image`, `keyring` behind a thin C-ABI driver; remove legacy `crates/rustsale-core` (`138.7k` LOC); bundle OpenSSL 3 DLLs/dylibs for Windows & macOS releases.

## 4. Phase 2 boundary: pure-TSX app + Rul stdio worker (spike #157)

Status: decided for Phase 2 (plan: [phase2-tsx-migration-plan.md](phase2-tsx-migration-plan.md)), backed by
spike #157 ([results](spike-157-results.md)). The worker and its protocol land with PR #161; the app's
pooled client is P2-1 (#166).

```text
+------------------------------------------------------------------+
| NSH app (app/, pure TSX; nsh.json has NO "rust")                 |
|   RulWorker client (worker.ts): ids, pending map, restarts,      |
|   512 KiB request guard; pool of N workers                       |
+-------------------------------+----------------------------------+
                                | process.spawn("rustsale-rul-worker",
                                |   {lines:true, stdin:"pipe"})
                                | NDJSON over stdin/stdout, no port
                                v
+------------------------------------------------------------------+
| rustsale-rul-worker (Rul AOT executable, cap STDIO|DIVERGE|FFI)  |
|   read loop -> {id, op, args} -> conv / db / crm entries         |
|   (the same generated code as the RLFX exports) -> {id, ok|err}  |
|   SQLite WAL in the app data dir; one connection per worker      |
+------------------------------------------------------------------+
```

Why: the `"rust"` field forces every app build and test to compile `native/` and
`rustsale-core` (43-min CI job). The worker builds with the `rul` CLI in about 0.1 s, the
pure-TSX app checks and tests in about 5 s, and the boundary avoids the per-call `mmap` of the
RLFX landing pad (0 vs 7 per call). A crash in Rul or SQLite kills only the worker; the client
rejects the pending calls and restarts it.

Rules:

1. **Protocol:** [`WORKER_PROTOCOL.md`](WORKER_PROTOCOL.md). One JSON object per line, replies
   matched by `id`, `err` as `{code,message}` (protocol) or a string (domain, legacy text).
2. **Payloads:** a request must be at most 512 KiB and a reply at most 1,000,000 B. Lists page,
   and media, AI and import data travel as file paths under the app data dir.
3. **Concurrency:** one worker is serial. Scale with a pool of worker processes. A single
   writer worker is recommended until write routing is designed.
4. **State:** db handles and caches live in a worker and die with it. The client reopens them
   after a restart. Writes that must not repeat carry idempotency keys.
5. **Lifecycle:** the worker exits on stdin EOF, and NSH kills the child on app teardown. Both
   were verified, including SIGKILL of the app.
6. **Cost:** ≈ 5 ms per call from TSX on NSH 0.8.1, against ≈ 1 ms inside the worker. This is
   fine for CRM screens. Hot streams such as chat need profiling first (Phase 2 issue P2-7).

Phase 2 issue list: [spike-157-results.md §5](spike-157-results.md#5-phase-2-issue-list-proposed).
