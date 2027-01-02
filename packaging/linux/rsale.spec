# RPM spec for the RSale (rsale, formerly rustsale-v4) Linux (GTK 4) release. Repackages the output of `nsh package --target linux`.
# Build: packaging/linux/build-rpm.sh <nsh-output-dir> <out-dir>
Name:           rsale
Provides:       rustsale-v4
Obsoletes:      rustsale-v4
Version:        %{?pkg_version}%{!?pkg_version:0.1.0}
Release:        %{?pkg_release}%{!?pkg_release:42}%{?dist}
Summary:        Sales CRM for customer conversations and outreach
License:        AGPL-3.0-only
BuildArch:      x86_64
AutoReqProv:    no
# A prebuilt runner: nothing to strip or split into debuginfo.
%global debug_package %{nil}
%global __strip /bin/true
# Since NSH v0.10.1 (PR #5650), the runner links GTK 4 at load time (DT_NEEDED) and lazily dlopens
# WebKitGTK 6.0 only if a WebView is opened (RSale opens none), so webkitgtk6.0 is optional.
Requires:       gtk4 >= 4.14
Suggests:       webkitgtk6.0
# AutoReqProv is off, so the floor of the build machine is declared by hand (the .deb does the same with
# `libc6 (>= <glibc that built it>)`). build-rpm.sh reads the newest GLIBC_ symbol of the runner and passes it as
# glibc_min (the 2.17 default only covers a manual rpmbuild without it). RS #502: the binaries link OpenSSL 3
# (NEEDED libssl.so.3 / libcrypto.so.3, the same sonames the PKGBUILD names, RS #489), not OpenSSL 4.
Requires:       glibc >= %{?glibc_min}%{!?glibc_min:2.17}
Requires:       libssl.so.3()(64bit)
Requires:       libcrypto.so.3()(64bit)
Requires:       sqlite-libs
Requires:       zlib
Requires:       gdk-pixbuf2
Source0:        rsale-root.tar.gz

%description
RSale is a native (GTK 4) desktop app for customer conversations, outreach and lead management.

%prep
%setup -q -c -T
tar -xzf %{SOURCE0}

%build

%install
cp -a . %{buildroot}/

%files
# Includes /opt/rsale/librsale_{worker,media,util,campaigns,fb_poller,license}.so
# (in-process RLFX v1 shared libraries, RS #742/#743/#744; never symlinked into /usr/bin)
# alongside /opt/rsale/rsale-rul-worker, /opt/rsale/rsale-media-worker, /opt/rsale/rsale-util-worker,
# /opt/rsale/rsale-campaign-scheduler, /opt/rsale/rsale-fb-poller, /opt/rsale/rsale-license-worker, and all other pure-Rul binaries.
/opt/rsale
/usr/share/rsale
/usr/bin/rsale
/usr/bin/rsale-*
/usr/bin/rustsale
/usr/bin/rustsale-cli
/usr/bin/rustsale-mcp
/usr/bin/rustsale-v4
/usr/share/applications/com.rsale.crm.desktop
/usr/share/icons/hicolor/512x512/apps/rsale.png

%changelog
* Mon Dec 28 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-71
- Video, audio & document sendFile support across daemon (streaming media_spool), CLI (chat send-file), and MCP (send_file) with per-channel size limits and security gate (#727/#728); Zalo asyncfile WebSocket cmd=601 fileUrl resolution and extention/zca-js payload fix (#729/#730); multi-channel Outbound Webhooks push subscriptions (#732/#733) with pure-Rul rsale-webhook-worker sidecar, agent_webhooks table, webhooks scope, HMAC-SHA256 signing, SSRF guard, and CLI/MCP/Settings UI; 100% pure Rul (16 pure-Rul binaries / 17 headless binaries), 0 Rust; includes everything in 0.1.0-70

* Sun Dec 27 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-70
- WhatsApp 1:1 @lid own-device DeviceSentMessage fan-out and incoming <receipt type="retry"> responder (#724/#725); 100% pure Rul, 0 Rust, no schema change; includes everything in 0.1.0-69

* Sun Dec 27 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-69
- CLI reliability & cross-platform fixes (#704/#717, #721/#722): fix macOS arm64 ABI and replace glibc-only imports (getenv/fopen) in rsale-cli, and prevent rsale-cli backup --output from silently overwriting existing files or corrupting the source --db; also includes CI rul-core test coverage gate (#716), sample-data user-guide screenshots (#718), and zalo-e2e flake fixes (#720); includes everything in 0.1.0-68 (0 Rust, no schema change)

* Sun Dec 27 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-68
- UI/UX, CLI & CI hygiene (#710/#713, #703/#714, #705/#708): redesign category selection and management UI/UX (searchable CategorySelect, cleaner Leads/CampaignCenter/OutreachLeads/Categories/LeadDetail/LeadImportDialog), unify XDG_DATA_HOME dataDir resolution across rsale-cli, desktop app, and launcher, and enforce sample-data-only guard for the public repository; includes everything in 0.1.0-67 (0 Rust, no schema change)

* Sun Dec 27 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-67
- Maps scraper & UI (#682/#683, #684/#685, #702/#709): reload unloaded Maps place pages once before retryable fault, restore "Retry email" button on Maps scraper screen, and write final job status once; CLI, MCP & agent guide (#688/#699, #689/#694/#700, #690/#691/#697, #692/#698, #693/#701): fix contacts timeline empty page, default --data-dir and create missing parent dirs in serve, keep total and paging keys for --fields on empty lists, list MCP tool names/scopes in bundled guide, and isolate CLI install test; docs & test fixtures (#695/#696, #705/#707): remove outdated v0.1.17 screenshots and use sample data in tests; includes everything in 0.1.0-66 (0 Rust, no schema change)

* Sun Dec 27 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-66
- RS #600 (PR #686): the agent flow no longer breaks. `rsale-cli chat timeline` / `contacts timeline --before` and the `rsale-mcp` / daemon `/mcp` `read_timeline` tool take the `nextCursor` object, so page 2 works instead of failing with -100; the bundled agent guide now shows the required `--data-dir` flag for `rsale-cli serve` and tells `rsale-mcp` users where the daemon and token are; includes everything in 0.1.0-65 (0 Rust, no schema change)

* Sat Dec 26 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-65
- RS #680 (PR #681): the Google Maps scraper now waits for the place URL when a search opens a single place directly, so that place is no longer lost or reported as an error; includes everything in 0.1.0-64 (0 Rust, no schema change)

* Fri Dec 25 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-64
- RS #655 (PR #658, #659, #660, #672, #674): the Maps job now runs the email step itself (no schema change; it fills email columns that already exist), the sidecar connects only to the DNS address that passed the SSRF check, and the DNS lookup counts against the request and site limits; #652 (PR #656), #663 (PR #665), #669 (PR #671, #675): the Maps queue follows jobs across the app and the daemon worker, starts the next job after a short daemon job, retries a failed start, and keeps a manual pause; #657 (PR #661, #673) and #676 (PR #678): inbound email text, subjects and encoded words are stored as valid UTF-8 (latin-1, windows-125x, ISO-8859-15; existing rows are not rewritten); #650 (PR #654) and #667 (PR #670): daemon, Zalo and Telegram text caps never cut a UTF-8 character; #677 (PR #679): the scraper skips places listed under a Google Maps partial-match notice; #651 (PR #653), #662 (PR #664): test-only fixes (0 Rust)

* Thu Dec 24 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-63
- RS #640 (PR #641): cloak-runtime no longer reports 0 results from unrelated text on a Maps page without a feed; #642 (PR #643): maps jobs created from the CLI now run and accept grid flags; #630 (PR #644): oversize agent.* HTTP requests are answered with 400, not 502; #629 (PR #645): the inbox reads display columns only for the returned rows; #646 (PR #649): the Maps job of a live worker has a single owner (flock on maps-job.lock, no schema change), so the app worker and the daemon worker no longer interrupt each other's job; #647 (PR #648): the scraper e2e suite runs in CI and tests no longer read the real database (0 Rust)

* Thu Dec 24 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-62
- RS #587 (PR #588), #631 (PR #636), #638 (PR #639): a Google Maps page the scraper cannot recognise now ends as feed_not_found instead of a silent completed job with 0 results, and card text is never read as an empty-result message; #625 (PR #626): four cramped layouts fixed at the 960x600 minimum window; #624 (PR #628): every agent.* daemon line is answered and deleted files are caught in wl-sync; #622 (PR #627) and #632 (PR #635): deterministic daemon tests and cloak-runtime tests in CI (0 Rust)

* Thu Dec 24 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-61
- RS #614 (PR #615): signalfd slot kept out of the scratch buffer for long data dirs; #616 (PR #618) and #619 (PR #621): descenders no longer clipped in Settings text and the Shell root; #617 (PR #620): agent.* in daemon_desktop.wl plus a .wl/.rul drift gate; PR #623: stable #488 N4 and #510 P99 tests (0 Rust)

* Thu Dec 24 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-60
- RS #600 (PR #612): Settings > AI Agents tab and agent.* daemon RPCs (agent.status and connect/disconnect, token management) (0 Rust)

* Thu Dec 24 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-59
- RS #609/#599/#589/#603/#602/#608: ForwardEmailDialog + multi-attachment MIME, 16-tool thin MCP, linear HTML sanitizer hardening, non-blocking daemon request intake (healthz), full daemon tests in CI (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-58
- RS #591 (PR #592): non-blocking chunked IMAP sync, directChatAccounts providerAccountKey, and AccountsHub deduplication (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-57
- RS #580 (PR #581): enterprise email reader — MIME spool, zero-XSS sanitizer, RFC 5322 Date, Gmail-style card (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-56
- RS #585 (PR #586): Google Maps scraper no longer treats a results heading without the feed as ready, so the page is waited on until the feed (or a real empty/single result) appears (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-55
- RS #551 (PR #582): Google Maps scraper treats 0-result and single-place no-feed pages as empty_or_single_result instead of failing (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-54
- RS #568 Multi-Account Complete (Waves 1-4): Wave 2 (#570) Multi-Account UI/UX (Unified Accounts Hub, 2-level inbox filter, sticky-reply guard), rsale-cli & rsale-mcp; Wave 3 (#571, PR #578) pure-Rul two-way multi-account Email SMTP/IMAP worker (rsale-email-worker), secret_vault & Composer Subject/CC; Wave 4 (#572, PR #579) Anti-Ban Pro (per-account SOCKS5/HTTP proxy dialer + accounts.testProxy, round_robin/sticky rotation + account_daily_counters + 4-channel Circuit Breaker, pure-Rul Email OAuth2 PKCE/XOAUTH2) (0 Rust)

* Wed Dec 23 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-53
- RS #561 (P0 #562 PR #573, P1 #563 PR #575, P2 #564 PR #567/#577): pure-Rul Storage Management (GC, SHA-256 dedup, relative spool paths, LRU cap & TTL, SQLite auto_vacuum=INCREMENTAL, delta/raw_payload pruning, FTS5 search, storage.* RPCs & Settings UI); RS #565 (PR #566): bundle pure-Rul rsale-kelvot-sync; RS #569: Wave 1 Multi-Account dynamic pool & RPCs (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-52
- RS #559 (PR #560): resolve WhatsApp cold-JID prekey failures (ob_pke), add 0-PII diagnostics & handle Zalo error_code=122 (zalo_stranger_search_blocked); includes RS #552 (0.1.0-51) Telegram msgs_ack timeout fix & HTTP Range streaming up to 2 GiB (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-51
- RS #552 (PR #557): fix 1ms msgs_ack timeout in tg-rl, periodic ACK flush, tp_recv >= 30s & HTTP/1.1 Range loopback streaming up to 2 GiB (telegram.streamMedia + daemon_ops.rul); includes RS #553/#554 (PR #556) Telegram 2 GiB video streaming & WhatsApp E2E image/sticker decrypt (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-50
- RS #555 (PR #558): WhatsApp/Zalo chat start JID & error handling, partial CLI leads update (--about); RS #553/#554 (PR #556): Telegram 2 GiB video streaming UI, daemon ping guard & WhatsApp E2E image/sticker decrypt; RS #549 (PR #550): pure-Rul rsale-kelvot-sync CLI (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-49
- RS #547 (PR #548): auto-focus composer and place caret at end on reply and compose actions (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-48
- RS #541 (PR #544): Telegram 512 KiB media/cross-DC fix, auto FILE_REFERENCE_EXPIRED refresh, video thumb & .webm/.tgs stickers, recalled text preservation, folder_id=1 & pin fix; RS #542 (PR #546): rsale-media-worker HTTP redirect + 100 MiB cap, WhatsApp 50 MiB & recalled preservation, Zalo eCard preview; RS #543 (PR #545): Telegram video/thumb/sticker UI, Zalo eCard & recalled message toggle (0 Rust)

* Tue Dec 22 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-47
- RS #536 (PR #537): unified single-owner rsale-daemon (--desktop) running GUI + Local API :8787 concurrently, zalo-worker.lock, auto-sync local-api-clients.json (0 Rust)

* Mon Dec 21 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-46
- RS #528 (closes RS #526): video message bubble + in-app video viewer (Zalo/Messenger/WhatsApp); RS #524 (refs RS #479 A2): WhatsApp app-state snapshot sync + owner purge; RS #527 (closes RS #525): Zalo media/file & group message forwarding via stageFromAttachment (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-44
- RS #521 (RS #478/#479 PR B): inbox hides archived chats and shows WhatsApp newsletter channels; RS #523 (closes RS #522): newsletter UI and Archived tab, archived/LIMIT/select-all fixes (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-43
- RS #517: Conversations.inboxCounts takes a platform list (no 1500 cap when filtering); RS #478: WhatsApp worker stores newsletter/channel messages (kind='newsletter'); RS #479 phase 2 A1: WhatsApp app-state sync of mute/pin/contacts (archive not written yet) (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-42
- RS #510: Inbox filters by several platforms at once; RS #478: channel_conversations migration adds the newsletter kind, runs automatically on first rw open (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-41
- RS #479 phase 1: WhatsApp app-state sync (key shares, MAC, LTHash); RS #508: CI runs rul-core/worker/tests (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-40
- RS #480: WhatsApp stranger pushname + communities in the group list; RS #506: Conversations.inboxCounts counts directly with COUNT (P99 98->24ms) and -104 only after 30s (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-39
- RS #500: PKGBUILD depends on openssl-3; RS #501: Conversations.inboxCounts; RS #481: WhatsApp rx hardening + client revision via /sw.js; RS #502: .rpm Requires OpenSSL 3 sonames, ldd smoke scans /opt/rsale subdirs (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-38
- RS #488: compact inbox filter (status tabs, channel popover, corner channel icon, 64px rows), per-channel unread counts via Conversations.inboxCounts (0 Rust)

* Sun Dec 20 2026 RSale Packagers <packaging@rustsale.invalid> - 0.1.0-37
- RS #484: package, binaries, process names and install files renamed rustsale-* to rsale-* (env vars RUSTSALE_* and rustsale.db keep their names); RS #482: Zalo catch-up log nits (0 Rust)

* Sun Dec 20 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-36
- RS-V4 #483: WhatsApp leaves passive mode (unified_session + <iq xmlns=passive><active/>) after login and pulls the offline backlog with <ib><offline_batch count=200/> until <ib><offline/>; new active_iq/offline_batch/offline_done diagnostics (0 Rust)

* Sun Dec 20 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-35
- RS-V4 #474: Zalo 1-1 catch-up by msgId cursor (user_msgid/group_msgid), forward paging, no lastId=null fallback; live push/undo no longer move the cursor (0 Rust)

* Sun Dec 20 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-34
- RS-V4 #465: WhatsApp group list via w:g2 participating, w:gp2 group notifications, keep named 0-message groups from HistorySync, 2 MiB on-demand rx buffers with oversize drop (GS-E413/WS-E413) (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-33
- RS-V4 #474: Zalo 1-1 catch-up re-ask (bounded, checkpoint never regresses) + zalo-worker.log diagnostics (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-32
- RS-V4 #465/#472/#473: WhatsApp linked-device name RustSale -> RSale; remove leftover visible "RustSale" strings (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-31
- RS-V4 #465/#471: wa-worker diagnostic log (logs/wa-worker.log 0600, no message content, masked ids, rotating) (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-30
- RS-V4 #469/#470: WhatsApp multi-device send (own devices via usync, DSM), group send with sender-key distribution, retry receipt with count + keys, prekey top-up on low stock (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-29
- RS-V4 #465/#467: WhatsApp sync on LID accounts (own @hosted device, notification ack, retry receipt, client-rev range, Vietnamese errors) (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-28
- RS-V4 #462: WhatsApp QR login fixed (current WA web client revision, RUSTSALE_WA_CLIENT_REV override) + distinct DNS/TCP/TLS/server-reject errors in Vietnamese (0 Rust)

* Sat Dec 19 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-27
- RS-V4 #456/#457/#458: Wave 1 150ms UI motion + iOS frosted glass on NSH v0.10.1; Wave 2 CLI-first rsale-cli (22 command groups, RSALE_* env + legacy compat) + thin 10-tool rsale-mcp + rsale-cli agent skill; Wave 3 TablePro-style README (EN/VI), active v4 docs sync & legacy docs archive (0 Rust)

* Fri Dec 18 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-26
- RS-V4 #449/#454: consolidate Rul regions (cli 57->32, zalo-worker 49->44); upgrade NSH v0.8.1 -> v0.10.1 (lazy dlopen WebKitGTK dropping libwebkitgtk-6.0/libjavascriptcoregtk from DT_NEEDED, lazy image threads, background image trim, reduced List overscan, -33.7% binary size); pure-Rul <=320px local thumbnail pipeline in rsale-media-worker (<dataDir>/thumbs 0600 LRU <=32 MiB/500 files, ABI-safe gdk-pixbuf2 + tier-1 pure-Rul PNG/JPEG/WebP/GIF-stream bomb guard + 256-entry negative cache) wired across all 4 channels (Zalo/WA/FB/Email) while preserving #451 lightbox invariants; PR_SET_THP_DISABLE + scratch region trim on rsale-zalo-worker and rsale-media-worker (0 THP, >70% worker PSS drop); bundle royalty-free 16-bit PCM notification.wav + single-load Sound.load/play exact-once chime across Settings test and 4-channel incoming notifications (0 Rust)

* Fri Dec 18 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-25
- RS-V4 #448/#451: standardise 38 non-vendor .rul files on Compact .rul + compact_rul_format CI gate; fix first-open ImageGalleryModal jitter/double-load across all 4 channels (stable <Each key={img.key}>, remove stacked double-fade + fadeDuration=0 + 150ms motion + 80ms initial stage settle keeping #414 RAM budget, skip redundant galleryMediaCache.ensure when crisp remoteUrl/cached copy is ready); fix Ctrl+V image paste & attach/drop race with lazy rsale-media-worker startup sweep (msp::sweep_spools only sweeps attachment-spool entries with lstat mtime > 300s, ensureMediaWorkerReady pre-warm before writeIncoming, and empty-PasteEvent X11/Wayland screenshot fallback to pure-Rul stageClipboardImage) (0 Rust)

* Fri Dec 18 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-24
- RS-V4 #434/#435/#442/#443/#446: pure-Rul zca-js v2.4.0 parity (dynamic apiVersion + SSRF guards, pre/post getServerInfo, 2-layer loginQR status=4, lastMsgId, 11 qmsgType); Zalo pending_message_reactions drain (R8/R6/R5) + C4 backfill skip + FB Messenger reaction removal sync + 46 UI reaction tokens & 200ms coalescer; clickable @mentions + Member Profile Card (4 channels) + live non-jumping inbox reorder + <=200ms UI motion guard; uncapped 4-tier pure-Rul Zalo deep member scan (get_group_link_info + board/poll + local evidence, batch 50 up to 2000) + multi-channel UI/bridge parity; Zalo media/link card ingest + open_db self-heal, pure-Rul Linux clipboard paste/drop (wl-paste/xclip, 0600, 8 MiB cap, magic sniff), and 4-channel real file sending (Zalo/WA/Messenger/Email) (0 Rust)

* Fri Dec 18 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-23
- RS-V4 #437/#438: live-refresh 1:1 conversation name & avatar across all 4 channels (Zalo outbound dName fix + S_240/S_241 profile refresh, WA db_av_store/QI_PN/QI_A self-chat & real title preservation, FB AV_PICK_V2 + title sync, UI inboxProfileChanged/inboxChannelsChanged split) and detached pure-Rul system.openDetached launcher in rsale-util-worker (pipe2 O_CLOEXEC + double-fork + setsid + close_range + execlp xdg-open, open-cache staging replacing .dat + exports/ dedup, 4-channel FileAttachmentCard click-to-open & external-link/folder-open/download actions) (0 Rust)

* Fri Dec 18 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-22
- RS-V4 #432: fix P0 Zalo group messages & multi-platform reactions (ingest_ws_event walks msgs+groupMsgs & reacts+reactGroups with cmd-pinned catch-up streams, migrate group history to get_cloud_message svc 19 /api/cm/getrecentv2 + getoldv2 + clean -69 + 0.1.0-21 empty-group upgrade heal + permanent-error-only 114 stamp, preserve group title from dName, RFC 6455 WS fragment reassembly + mixed undo + 2-layer data unwrap + numeric zw diag; Zalo real cmd 612/610/611 JSON-string content reaction parse + uidFrom 0 self mapping + rIcon/rType normalize; WhatsApp HistorySync kind 2/field 32 reactions + outbound setReaction protobuf field 46; FB Messenger Graph API reactions sync + facebookPoller reaction-only invalidation; core worker actions.react channel gate & UI setReaction channel routing + read-only pills) (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-21
- RS-V4 #426: fix 4 P0 Zalo bugs (_unwrap_zalo_resp inner AES data unwrap, reaction service 17/alias 18 + 7 emojis + populated reactions, outbound dedup + 100% ISO-8601 UTC timestamps + 0.1.0-20 DB self-healing, WS delivered/seen receipts + monotonic sweep, sticker metadata), port RustSale v2 & modern multi-channel Chat/Group UI/UX (pin/mute/unread + desktop mute suppression, multi-select batch ops, collapsible right Info Drawer with Shared Media, 6-state delivery ticks, active-thread unread badge fix, GTK4 modal height fix + Discord Markdown Templates editor) (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-20
- RS-V4 #424: Zalo/WhatsApp worker supervisors tolerate a busy worker (pingTimeoutMs 15 s), non-sensitive stderr/exit/stall diagnostics, automatic recovery from a transient dead state (cooldown + screen open; fatal exits 75/64/78 and explicit stop stay dead), Facebook Messenger poller timeout 45 s, honest Zalo "Kiểm tra" toast and reactive Badge/Tabs colours (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-19
- RS-V4 #422: Zalo post-connect backfill (groups, top-20 active group history, friends/profiles with lead inheritance), cursor-based zalo.sync_group_history RPC + ConversationScreen pagination, WS self_listen hardening, and version-agnostic single-file Backup & Restore (.rsbak streaming ZIP + raw SQLite, cloud-safe sanitization + VACUUM scrub, pre-restore 0600 backup, idempotent smart merge preserving live sessions, CLI + Settings UI) (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-18
- RS-V4 #420: hotfix post-confirm Zalo QR handshake (getServerInfo FLAGS_NO_ZPW fixing 18022, RFC 6265 Max-Age<=0/Expires eviction, multi-domain zpw_sek specificity & 102 retry, 16 KiB Cookie header cap, and sanitized Vietnamese diagnostic codes) (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-17
- RS-V4 #418: hotfix live Zalo QR login against id.zalo.me (Origin/Referer headers, Chrome 131 UA, relative Location redirects, TLS EOF parsing, 15s long-poll tolerance, Vietnamese worker errors, and QR modal temp-close + 3x auto-refresh UX) (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-16
- RS-V4 #412/#414: fullscreen lightbox GPU zoom/fixed decode box + filmstrip +-8 windowing + B2B chat wallpaper, LRU-8 media cache with thumbnail-first previews, startup scraper-worker race fix, and 45s idle auto-stop for auxiliary Rul sidecars (0 Rust)

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-15
- RS-V4 #403/#405/#409: pure-Rul upstream avatar fetching (FB Graph, WhatsApp IQ, Zalo getUserInfo), conversation bubble hover actions, fail-closed SNI IconPixmap E2E gate and test hardening for 0.1.0-15

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-14
- RS-V4 #406: rebrand application to RSale with Nexus Pillar 512px icon, Name=RSale desktop entry, find_runner() RSale priority, /usr/bin/rsale -> /usr/bin/rustsale-v4 GUI symlink, and updated OS-shell/CI verification for 0.1.0-14

* Thu Dec 17 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-13
- RS-V4 #400 (Parent #398, M1b): replace /usr/bin/rustsale-v4 symlink with POSIX sh launcher wrapper exporting MALLOC_ARENA_MAX=2 and MALLOC_TRIM_THRESHOLD_=131072 before exec /opt/rsale/RustSale, and update OS-shell/CI verification for 0.1.0-13

* Wed Dec 16 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-12
- RS-V4 #385: replace legacy Rust rsale-engine sidecar with pure-Rul rsale-wa-worker (wa-rl), remove all Rust crates/vendor/Cargo files, and tighten CI to 0 .rs files repo-wide

* Wed Dec 16 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-11
- RS-V4 #388 (#389..#392): pure-Rul Zalo & Facebook Messenger missed-message catch-up sync, native click-outside/Escape popovers across all 4 channels, ConversationScreen media blob:/LRU-24 RAM fix, and idle CPU/child-process optimization

* Wed Dec 16 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-10
- RS-V4 #386: fix TLS 1.3 multi-record truncation in pure-Rul license worker, decimal currency parsing, OpenSSL error queue hygiene, and LicenseModal connection-error retry UX

* Wed Dec 16 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-9
- GA cutover release on master: retire legacy nsh-v3-gates CI, enable v4 CI gates on master, keep all 13 Linux/headless binaries and fail-closed Supabase gate (RS-V4 #381)

* Wed Dec 16 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-8
- Prune rustsale-core and rsale-engine to WhatsApp-only (5 ops + supervisor) and retire Phase-1 Rust crates / rul v1.2.0 CI (RS-V4 #380)
- Wire 4 pure-Rul worker binaries (rsale-license-worker, rsale-util-worker, rsale-scraper-worker, rsale-media-worker) into 13-binary Linux and headless container packaging

* Tue Dec 15 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-7
- Bundle pure-Rul rsale-zalo-worker (9th binary), wire Kết bạn Zalo, and remove legacy Rust crates/zca-rs (RS-V4 #370 / Epic #366)
- Desktop UI/UX upgrades: drag-pan lightbox, selectable chat text, multi-platform link cards & pinned dropdown (RS-V4 #371), global search quick-clear X, UI-thread transitions & Markdown Template Studio (RS-V4 #372)

* Mon Dec 14 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-6
- Bundle pure-Rul rsale-campaign-scheduler & in-daemon campaign tick/RPC (RS-V4 #355) and rsale-fb-poller (RS-V4 #356)

* Mon Dec 14 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-5
- rsale-rul-worker: add googleMaps.pauseQueuedJob so a queued Google Maps scrape job can be paused (RS-V4 #354)

* Mon Dec 14 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-4
- Bundle Phase 3 Rul binaries (rsale-daemon, rustsale-mcp, rustsale-cli) with /usr/bin symlinks alongside GUI runner

* Mon Nov 23 2026 RustSale Packagers <packaging@rustsale.invalid> - 0.1.0-1
- First Linux package: GTK 4 runner plus its declared dependencies
- Require glibc >= 2.44 and the OpenSSL 4 sonames, so dnf refuses the install on Fedora 44 and older
