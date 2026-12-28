// RS #385 M4a: shared wam.mem layout for the WhatsApp worker modules (textually included).
// wa-rl owns 0x0000..0x4FFF (secret/state windows) and the arenas 0x00100000..0x003FFFFF
// (signal 0x100000, store 0x1C0000, ws 0x200000, pair 0x300000). The worker uses 0x00400000..0x004FFFFF.
const WB = 0x00400000;
const WB_END = 0x00800000;

const L_DATA_DIR = 0x00400000;   // 4096 B: absolute data dir (no trailing slash)
const L_SESS_DIR = 0x00401000;   // 4096 B: <data>/whatsapp-sessions
const L_DB_PATH  = 0x00402000;   // 4096 B: <data>/rustsale.db
const L_TMP1     = 0x00403000;   // 4096 B: path scratch
const L_TMP2     = 0x00404000;   // 4096 B: path scratch
const L_ST       = 0x00405000;   // 256 B: i64 state words
const ST_DD_LEN  = 0x00405000;
const ST_SD_LEN  = 0x00405008;
const ST_DB_LEN  = 0x00405010;
const ST_INIT    = 0x00405018;
const ST_DB_OPEN = 0x00405020;
const ST_REAUTH  = 0x00405028;   // accounts re-auth'd at boot
const ST_PIN_ACC = 0x00405030;   // RS #569: --account-id <N> (0 = legacy)
const ST_LOGIN_ONLY = 0x00405038; // RS #569: 1 when --login-only
const ST_EXIT_NOW = 0x00405040;  // RS #569: 1 when --login-only completed login and should exit 0
const ST_CLI_ATTLEN = 0x00405048; // RS #569: length of --attempt-id (0..64)
const ST_PID     = 0x00405050;   // RS #569: cached getpid() for outbox jitter
const ST_CUR_ACC = 0x00405058;   // RS #569: mirror of active SUP_ACC for db_bridge event emitters
const L_CLI_ATT  = 0x00405080;   // RS #569: 64 B CLI --attempt-id bytes
const L_ACCT     = 0x00406000;   // 64 rows x 512 B (id, fnlen, fn[256], keylen, key[200])
const ACCT_ROW   = 512;
const ACCT_MAX   = 64;
const L_EVT      = 0x00410000;   // 64 KiB NDJSON event builder
const EVT_CAP    = 0x00010000;
const L_SQLT     = 0x00420000;   // 64 KiB SQL text staging

// ---- M4a step (b)/(c) additions (all inside WB..WB_END) ----
const L_REC      = 0x00430000;   // 256 B: login upsert record (5 spans: key, phone, lid, push, fname)
const L_LG       = 0x00431000;   // 4 KiB: login state machine + key material
const L_LGP      = 0x00432000;   // 4 KiB: temp session db path of the active login attempt
const L_PR       = 0x00440000;   // 64 KiB: PairResult blob
const L_WA       = 0x00450000;   // 64 KiB work buffer A (rx tape)
// RS #465: big rx window for frames that do not fit the wa_ws arena buffers (see vendor/wa_ws.rs481.patch, ws_set_big). Allocated on demand
// (mem is grown only when such a frame arrives). It overlays the media plaintext zone (MB_PLAIN..): transient, the tape is consumed before
// ob_tick can touch media (wa_sup.wl sup_tick), and ob_media is synchronous. Layout: tape 4 MiB | ciphertext 2 MiB | plaintext 2 MiB | inflate 2 MiB.
const RX_BIG     = 0x00800000;
const RX_BIG_TAPE = 0x00400000;
const RX_BIG_BUF = 0x00200000;   // wire cap (Noise frame) = plaintext cap = inflate cap = 2 MiB
// Mirrors vendor/wa_ws.rul (W_BIGN / W_ACC in wam.mem 0x4800..0x49FF): while wa_ws collects an oversize Noise frame into big_ct()
// ((ld64le(WS_ACC) & 15) == 1) or holds one awaiting decrypt (ld64le(WS_BIGN) != 0), big_ct() overlays MB_PLAIN + 4 MiB..6 MiB.
const WS_BIGN    = 0x48F8;
const WS_ACC     = 0x4930;
const L_WB       = 0x00460000;   // 64 KiB work buffer B (tx tape / device blob)
const L_WC       = 0x00470000;   // 64 KiB work buffer C (qr text)
const L_WE       = 0x00480000;   // 64 KiB work buffer E (client payload)
const L_RPL      = 0x00490000;   // 64 KiB reply / event builder
const RPL_CAP    = 0x00010000;
const L_ENV      = 0x004A0000;   // 4 KiB env var scratch
const L_POLL     = 0x004A1000;   // 64 B pollfd array
const L_REQ      = 0x00500000;   // request line buffer (1 MiB + 64 KiB)
const REQ_CAP    = 0x00110000;

// ---- M4a step 4: messaging layer (inside L_REQ end .. WB_END) ----
const M_SESS     = 0x00610000;   // 256 KiB signal session / sender-key blob (in)
const M_SESS2    = 0x00650000;   // 256 KiB signal session / sender-key blob (out)
const M_SESS_CAP = 0x00040000;
const M_PT       = 0x00690000;   // 64 KiB decrypted (padded) payload
const M_PT2      = 0x006A0000;   // 64 KiB unpadded Message protobuf
const M_PT_CAP   = 0x00010000;
const M_META     = 0x006B0000;   // 256 B PreKeySignalMessage metadata
const M_PRM      = 0x006B0100;   // 384 B Signal session init params
const M_G        = 0x006B0300;   // 256 B message-layer globals
const G_SP       = 0x006B0300;   // M_STR bump pointer
const G_ERR      = 0x006B0308;   // sticky error flag
const M_CUR      = 0x006B0400;   // 4 x 64 B protobuf cursors
const M_SC       = 0x006B0500;   // 256 B scan state (spans of the current Message layer)
const M_ROLE     = 0x006B0600;   // 16 x 8 B media field roles
const M_REC      = 0x006B1000;   // 0x200 B normalized inbound record (see R_*)
const M_STR      = 0x006C0000;   // 256 KiB per-message string arena
const M_STR_END  = 0x00700000;

// inbound record (u64 slots; strings are spans, 0 = absent)
const RC_ACC = 0x006B1000;    // int channel_account_id
const RC_CHAT = 0x006B1008;   // span normalized chat jid
const RC_GRP = 0x006B1010;    // int 1 group, 2 newsletter / channel (RS #478)
const RC_SENDER = 0x006B1018; // span normalized sender jid
const RC_PHONE = 0x006B1020;  // span digits (7..15) or 0
const RC_PMID = 0x006B1028;   // span provider message id
const RC_NAME = 0x006B1030;   // span push name
const RC_TS = 0x006B1038;     // int unix seconds
const RC_KIND = 0x006B1040;   // int 0 text, 1 media, 2 reaction, 3 revoke, 4 receipt, -1 none
const RC_TEXT = 0x006B1048;
const RC_QID = 0x006B1050;
const RC_QPART = 0x006B1058;
const RC_ATYPE = 0x006B1060;
const RC_CTYPE = 0x006B1068;
const RC_MIME = 0x006B1070;
const RC_FNAME = 0x006B1078;
const RC_SIZE = 0x006B1080;   // int
const RC_URL = 0x006B1088;
const RC_THUMB = 0x006B1090;
const RC_META = 0x006B1098;
const RC_EMOJI = 0x006B10A0;
const RC_TGT = 0x006B10A8;
const RC_RCPT = 0x006B10B0;
const RC_FME = 0x006B10B8;    // int flags: bit0 fromMe (outbound), bit1 history sync (read, no live delta)
const RC_GNAME = 0x006B10C0;  // span group subject (history sync conversation name) or 0
const RC_MJ = 0x006B10C8;     // span: RS #442 JSON array [{"j":jid,"u":digits,"p":utf16 pos,"l":utf16 len}] of the mentioned jids found in the text, or 0
const RC_END = 0x006B10D0;

// ---- M4a step 5: outbox / media layer (0x00700000..WB_END is eager; MB_* is grown on demand with wa_crypto::ensure) ----
const OB_CTL     = 0x00700000;   // 4 KiB outbox state
const OB_ST      = 0x00700000;   // 0 idle, 1 wait media_conn, 2 wait prekey bundle(s), 3 wait ack, 4 resume, 5 wait usync devices, 6 wait group metadata
const OB_DL      = 0x00700008;   // deadline of the current wait (monotonic ms)
const OB_NC      = 0x00700010;   // next claim time (monotonic ms)
const OB_IQ      = 0x00700018;   // iq counter
const OB_SP      = 0x00700020;   // OB_STR bump pointer
const OB_MCEXP   = 0x00700028;   // media_conn expiry (monotonic ms), 0 = none
const OB_MCAL    = 0x00700030;   // media_conn auth length
const OB_MCHL    = 0x00700038;   // media_conn host length
const OB_ISMED   = 0x00700040;   // 1 when the current job carries media
const OB_PBLEN   = 0x00700048;   // length of the Message protobuf in OB_PB
const OB_PMIDL   = 0x00700050;   // length of the generated provider message id
const OB_ERRC    = 0x00700058;   // error class of the last failure
const OB_MBLEN   = 0x00700060;   // plaintext media length
const OB_MELEN   = 0x00700068;   // encrypted media length (enc || mac)
const OB_HALT    = 0x00700070;   // 1 = auth failure, stop draining
const OB_BOOT    = 0x00700078;   // 1 once boot recovery ran
const OB_BOK     = 0x00700080;   // 1 when the prekey bundle of the current job is parsed into OB_BNDL
const OB_IQL     = 0x00700088;   // length of the expected IQ id (OB_IQID)
const OB_MT      = 0x00700090;   // msg type of the last encrypt (2 msg, 3 pkmsg)
const OB_DPATH   = 0x00700098;   // span: CDN direct_path of the uploaded media
const OB_MKIND   = 0x007000A0;   // media kind of the current job (0 text, 1 image, 2 video, 3 audio, 4 document)
const OB_CAMP    = 0x007000A8;   // campaign engine state base (see wa_camp.wl)
const OB_BNDL    = 0x00700700;   // 256 B parsed prekey bundle: +0 reg(u32le) +4 skey id +8 opk id +12 opk flag +16 identity +48 skey pub +80 sig +144 opk pub
const OB_ERRB    = 0x00700800;   // 256 B error text
const OB_ERRB2   = 0x00700900;   // 256 B error text (prefixed)
const OB_CDNB    = 0x00700A00;   // 128 B CDN base url (env)
const OB_PW      = 0x00700A80;   // 16 B protobuf writer ctx (outer)
const OB_PW2     = 0x00700A90;   // 16 B protobuf writer ctx (nested)
// RS #559: outbox prekey/usync diagnostics & retry state (0x00700AA0..0x00700AFF, free gap before OB_NTH)
const MD_PK_REQ  = 0x00700AA0;   // devices requested in last md_send_pk
const MD_PK_RX   = 0x00700AA8;   // <user> nodes seen in last prekey <list>
const MD_PK_OK   = 0x00700AB0;   // bundles parsed ok
const MD_PK_FAIL = 0x00700AB8;   // matched <user> nodes that failed ob_parse_user
const MD_PK_MISS = 0x00700AC0;   // <user> nodes whose JID matched no MD_DEV entry
const MD_PK_UERR = 0x00700AC8;   // last per-user <error code> in prekey response
const MD_PK_WHY  = 0x00700AD0;   // last parse failure reason (1 uerr, 2 reg, 3 id, 4 skey, 5 skey_f, 6 nolist, 7 jid_miss)
const MD_PK_HASO = 0x00700AD8;   // 1 when last md_send_pk batch included own device(s)
const OB_NTH     = 0x00700B00;   // 128 B in-memory normalized thread jid (RS #555 defense-in-depth)
const MD_RLID    = 0x00700B80;   // 64 B RS #559: recipient bare @lid JID learned from usync
const MD_JCAN    = 0x00700BC0;   // 64 B RS #559: canonicalized JID scratch for md_parse_bundles
const OB_INFO    = 0x00700C00;   // 64 B hkdf info
const OB_TOK     = 0x00700C40;   // 64 B url token
const OB_MCAUTH  = 0x00700100;   // 256 B
const OB_MCHOST  = 0x00700200;   // 256 B
const OB_PMID    = 0x00700300;   // 48 B
const OB_IQID    = 0x00700340;   // 32 B
const OB_KEYS    = 0x00700400;   // 256 B: media key (32) | derived 112 | sha256 plain (32) | sha256 enc (32)
const OB_NUMB    = 0x00700600;   // 64 B number scratch
const OB_REC     = 0x00701000;   // u64 slots of the claimed job
const OB_JOB     = 0x00701000;   // span job id
const OB_MID     = 0x00701008;   // int message id
const OB_CID     = 0x00701010;   // int conversation id
const OB_THREAD  = 0x00701018;   // span external thread id (jid)
const OB_KIND    = 0x00701020;   // span conversation kind
const OB_CTYPE   = 0x00701028;   // span content type
const OB_TEXT    = 0x00701030;   // span text
const OB_CJSON   = 0x00701038;   // span content_json
const OB_CLIENT  = 0x00701040;   // span provider client message id
const OB_BATCH   = 0x00701048;   // span send batch id
const OB_ATTEMPT = 0x00701050;   // int attempt count (after claim)
const OB_HASATT  = 0x00701058;   // int
const OB_ATYPE   = 0x00701060;   // span
const OB_AMIME   = 0x00701068;   // span
const OB_AFNAME  = 0x00701070;   // span
const OB_ASIZE   = 0x00701078;   // int
const OB_APATH   = 0x00701080;   // span
const OB_MURL    = 0x00701088;   // span (CDN url)
const OB_MMETA   = 0x00701090;   // span (metadata json)
const OB_ACC     = 0x00701098;   // int account id
const OB_ERRSP   = 0x007010A0;   // span last error text
const OB_RECEND  = 0x007010B0;
// RS #469: multi-device / group fan-out state (OB_CTL tail 0x00700C80..0x00700FFF + 0x00794000..0x0079FFFF, the unused tail of the OB_JSON window)
const MD_OK      = 0x00700C80;   // 1 = device list of the current job is known
const MD_N       = 0x00700C88;   // entries in MD_DEV
const MD_BF      = 0x00700C90;   // 1 = prekey bundles of the current job were requested (or none were needed)
const MD_CEXP    = 0x00700C98;   // expiry of the cached device list (monotonic ms), 0 = none
const MD_CTL     = 0x00700CA0;   // length of the cached thread jid (MD_CTH)
const MD_OWNL    = 0x00700CA8;   // length of the own bare jid (MD_OWN)
const MD_GOK     = 0x00700CB0;   // 1 = group participants are known (MD_PAR)
const MD_GN      = 0x00700CB8;   // entries in MD_PAR
const MD_FALL    = 0x00700CC0;   // 1 = usync failed: fall back to the single device of the thread
const MD_OWNDL   = 0x00700CC8;   // length of the own device jid (MD_OWND)
const MD_ANYPK   = 0x00700CD0;   // 1 when at least one pkmsg went into the stanza being built
const MD_OWNUC   = 0x00700CD8;   // own devices in MD_DEV (they get the DeviceSentMessage copy)
const MD_SKL     = 0x00700CE0;   // length of the own SenderKeyDistributionMessage in MD_SKB
const MD_ALM     = 0x00700CE8;   // 1 = the group is LID addressed
const MD_WR      = 0x00700CF0;   // <to> nodes written by the last sd_parts
const MD_OWN     = 0x00700D00;   // 64 B own bare jid (user@server) in the domain of the thread
const MD_OWND    = 0x00700D40;   // 64 B own device jid (user:device@server)
const MD_CTH     = 0x00700D80;   // 128 B thread jid the cached device list belongs to
const MD_SKB     = 0x00700E00;   // 128 B own SenderKeyDistributionMessage of the current group
const MD_KEYB    = 0x00700E80;   // 192 B composite sender-key store keys
const MD_SENT    = 0x00700F40;   // 128 B one byte per device: 1 = got our SKDM in the stanza being built
const MD_NO_WA   = 0x00700FC0;   // RS #555: 1 = usync reported recipient not on WhatsApp (contact type="out" or error 404)
const MD_US_ZERO = 0x00700FC8;   // RS #555: 1 = usync result had 0 devices for 1:1 recipient
const MD_PK_404  = 0x00700FD0;   // RS #555: 1 = prekey fetch returned <error code="404"> for a 1:1 recipient device
const MD_RLIDL   = 0x00700FD8;   // RS #559: length of MD_RLID (0 = none)
const MD_PK_SOLO = 0x00700FE0;   // RS #559: 1 = retried prekey fetch with recipient-only batch
const MD_LID_TRY = 0x00700FE8;   // RS #559: 1 = retried prekey fetch using resolved @lid JID
const MD_US_ERR  = 0x00700FF0;   // RS #559: last <error code> in usync response
const MD_PK_IQE  = 0x00700FF8;   // RS #559: last IQ-level <error code> on prekey batch
const MD_ESZ     = 64;           // device entry: +0 jid length, +8 flags (1 own, 2 session, 4 bundle), +16 jid (<= 47 B)
const MD_MAX     = 128;
const MD_DEV     = 0x00794000;   // 128 x 64 B device entries
const MD_BND     = 0x00796000;   // 128 x 256 B parsed prekey bundles (same layout as OB_BNDL)
const MD_PAR     = 0x0079E000;   // 128 x 64 B group participants: +0 jid length, +8 jid (<= 47 B)
const OB_STR     = 0x00710000;   // 256 KiB job string arena
const OB_STR_END = 0x00750000;
const OB_PB      = 0x00750000;   // 64 KiB Message protobuf
const OB_PB2     = 0x00760000;   // 64 KiB nested media message
const OB_PAD     = 0x00770000;   // 64 KiB padded plaintext
const OB_ENC     = 0x00780000;   // 64 KiB ciphertext
const OB_BUF_CAP = 0x00010000;
const OB_JSON    = 0x00790000;   // 16 KiB media metadata json
const OB_HTTP    = 0x007A0000;   // 64 KiB http request head / response
const OB_HTTP_CAP = 0x00010000;
const OB_SOCK    = 0x007B0000;   // 4 KiB socket scratch (sockaddr, pollfd)
const OB_BODY    = 0x007C0000;   // 64 KiB response body copy
const MB_PLAIN   = 0x03000000;   // media plaintext (grown on demand; 51 MiB slot, disjoint from RX_BIG & HS_*)
const MB_CAP     = 0x03200000;   // 50 MiB (RS #542)
const MB_ENC     = 0x06300000;   // media enc||mac (51 MiB slot)
const MB_END     = 0x09600000;   // 150 MiB (fits inside wam.mem 160 MiB = 0x0A000000)

// campaign engine scratch (OB_CAMP block, 0x7000A8..0x7000FF)
const CP_NEXT    = 0x007000A8;   // next campaign step (monotonic ms)
const CP_MIN     = 0x007000B0;   // rate_limit_min_delay_secs of the active campaign
const CP_MAX     = 0x007000B8;   // rate_limit_max_delay_secs
const CP_BURST   = 0x007000C0;   // burst_limit_per_batch (1..100)
const CP_PAUSE   = 0x007000C8;   // burst_pause_secs
const CP_CNT     = 0x007000D0;   // recipients enqueued in the current burst
const CP_CID     = 0x007000D8;   // id of the active campaign

// ---- RS #403: WhatsApp profile-picture (w:profile:picture) fetcher; 0x007E0000..0x007E3FFF (inside WB_END, after OB_BODY) ----
const AV_CTL     = 0x007E0000;   // 4 KiB state words
const AV_ST      = 0x007E0000;   // 0 idle, 1 waiting for the IQ answer
const AV_DL      = 0x007E0008;   // deadline of the IQ in flight (monotonic ms)
const AV_NEXT    = 0x007E0010;   // earliest time of the next action (monotonic ms)
const AV_CYC_T   = 0x007E0018;   // start of the current rate window (monotonic ms)
const AV_CNT     = 0x007E0020;   // IQs sent in the current window
const AV_IQN     = 0x007E0028;   // iq counter
const AV_IQL     = 0x007E0030;   // length of AV_IQID
const AV_JL      = 0x007E0038;   // length of AV_JID
const AV_CURL    = 0x007E0040;   // length of AV_CUR (pass cursor)
const AV_WARM    = 0x007E0048;   // 1 once the post-connect warm-up delay was armed
const AV_CFG_OK  = 0x007E0050;   // 1 once the env config was read
const AV_C_OFF   = 0x007E0058;   // 1 = fetcher disabled (RUSTSALE_WA_AVATAR_FETCH=0)
const AV_C_WARM  = 0x007E0060;   // ms to wait after (re)connect before the first query
const AV_C_GAP   = 0x007E0068;   // ms between two queries
const AV_C_CYC   = 0x007E0070;   // rate window (ms)
const AV_C_MAX   = 0x007E0078;   // max queries per window
const AV_C_PASS  = 0x007E0080;   // ms between two full passes over the candidate list
const AV_IQID    = 0x007E0100;   // 32 B iq id
const AV_JID     = 0x007E0200;   // 128 B target jid of the IQ in flight
const AV_CUR     = 0x007E0300;   // 128 B pass cursor (last jid examined)
const AV_ENVB    = 0x007E0400;   // 32 B env scratch
const AV_RING    = 0x007E0800;   // 64 x 16 B cooldown ring: +0 fnv32 of the jid, +8 expiry (monotonic ms)
const AV_RING_N  = 64;

// ---- RS #465: WhatsApp group list sync (w:g2 participating); 0x007E3000..0x007E3FFF (free window between AV and HS) ----
const GS_ST      = 0x007E3000;   // 0 idle, 1 waiting for the IQ answer
const GS_DL      = 0x007E3008;   // deadline of the IQ in flight (monotonic ms)
const GS_NEXT    = 0x007E3010;   // earliest time of the next list query (monotonic ms)
const GS_IQN     = 0x007E3018;   // iq counter
const GS_IQL     = 0x007E3020;   // length of GS_IQID
const GS_WARM    = 0x007E3028;   // 1 once the post-connect warm-up was armed
const GS_CFG_OK  = 0x007E3030;   // 1 once the env config was read
const GS_C_OFF   = 0x007E3038;   // 1 = disabled (RUSTSALE_WA_GROUPS_SYNC=0)
const GS_C_WARM  = 0x007E3040;   // ms to wait after (re)connect before the first query
const GS_C_GAP   = 0x007E3048;   // minimum ms between two queries
const GS_C_FULL  = 0x007E3050;   // 1 = ask for participants + description (RUSTSALE_WA_GROUPS_FULL=1)
const GS_WANT    = 0x007E3058;   // 1 = a live event hinted that the list changed
const GS_BAD     = 0x007E3060;   // queries lost in flight (connection dropped before the answer); >=2 gives up the list for this boot
const GS_FULLQ   = 0x007E3068;   // 1 while the query in flight asked for participants
const GS_NGRP    = 0x007E3070;   // groups stored by the last answer
const GS_NOFULL  = 0x007E3078;   // 1 = a full (members) query was lost: members stay off until the worker restarts; a light success never clears it
const GS_LOST    = 0x007E3080;   // RS #481: 1 = an oversize frame was dropped while the answer was awaited (it may have been the answer): decided when the guard expires
const RV_CACHE   = 0x007E3088;   // RS #481: client revision read from web.whatsapp.com (0 = none yet)
const RV_NEXT    = 0x007E3090;   // monotonic ms before which the page is not fetched again (6 h after a success, 10 min after a failure)
const GS_IQID    = 0x007E3100;   // 32 B iq id
const GS_ENVB    = 0x007E3200;   // 32 B env scratch

// ---- RS #483: WhatsApp active IQ + offline pull (ib offline_preview/offline_batch); 0x007E3800..0x007E3BFF (free window inside the GS block) ----
const OF_AQ      = 0x007E3800;   // 0 none, 1 = the active IQ was sent and its answer is pending
const OF_AQ_DL   = 0x007E3808;   // deadline of that answer (monotonic ms)
const OF_IQN     = 0x007E3810;   // active iq counter
const OF_IQL     = 0x007E3818;   // length of OF_IQID
const OF_ACTIVE  = 0x007E3820;   // 1 while the offline backlog of the current connection is being delivered
const OF_DONE    = 0x007E3828;   // 1 once <ib><offline/> was seen on the current connection
const OF_TOTAL   = 0x007E3830;   // stanzas announced by <offline_preview count>
const OF_PROC    = 0x007E3838;   // stanzas with an offline attribute received
const OF_ARM     = 0x007E3840;   // 1 = batch continuation armed (offline_resume.rs send_first_batch)
const OF_INFL    = 0x007E3848;   // 1 = a batch is in flight and its first stanza has not arrived yet (prev_batch_inflight)
const OF_NEXT    = 0x007E3850;   // monotonic ms when the next batch may be sent (0 = none scheduled)
const OF_NB      = 0x007E3858;   // batches sent on the current connection
const OF_IQID    = 0x007E3900;   // 32 B iq id
const OF_TAPE    = 0x007E3A00;   // 512 B tape scratch for the ib / iq sent from this file (256..: digit scratch)

// ---- RS #424: HistorySync (WhatsApp history download + ingest); 0x007E4000..0x007EFFFF + eager-grown 0x02800000..0x03FFFFFF ----
const G_HIST     = 0x006B0328;   // 1 while a history message is being turned into a record (skips SKDM store, live-only effects)
const HS_CTL     = 0x007E4000;   // 4 KiB state words
const HS_ST      = 0x007E4000;   // 0 idle, 1 download pending, 2 ingesting
const HS_NEW     = 0x007E4008;   // 1 when rec_proto staged a notification (HS_S*)
const HS_SLEN    = 0x007E4010;   // staged inline payload length (bytes at HS_INL)
const HS_SDPL    = 0x007E4018;   // staged directPath length
const HS_STYPE   = 0x007E4020;   // staged syncType
const HS_SFLEN   = 0x007E4028;   // staged fileLength
const HS_SHAS    = 0x007E4030;   // staged flags: bit0 sha, bit1 encsha, bit2 key
const HS_POS     = 0x007E4038;   // ingest cursor (absolute offset into HS_RAW)
const HS_END     = 0x007E4040;   // end of the decoded HistorySync
const HS_NCONV   = 0x007E4048;   // conversations ingested (current blob)
const HS_NMSG    = 0x007E4050;   // messages ingested (current blob)
const HS_DPL     = 0x007E4058;   // active directPath length
const HS_ATYPE   = 0x007E4060;   // active syncType
const HS_AFLEN   = 0x007E4068;   // active fileLength (declared)
const HS_TX      = 0x007E4070;   // 1 while a history write transaction is open
const HS_NB      = 0x007E4078;   // messages in the open transaction
const HS_NSKIP   = 0x007E4080;   // messages skipped (not renderable) in the current blob
const HS_NTOT    = 0x007E4088;   // messages ingested over all blobs (diagnostic)
const HS_AFL     = 0x007E4090;   // active flags (as HS_SHAS)
const HS_SSHA    = 0x007E4100;   // 32 B staged fileSha256
const HS_SESHA   = 0x007E4120;   // 32 B staged fileEncSha256
const HS_SKEY    = 0x007E4140;   // 32 B staged mediaKey
const HS_ASHA    = 0x007E4160;   // 32 B active fileSha256
const HS_AESHA   = 0x007E4180;   // 32 B active fileEncSha256
const HS_AKEY    = 0x007E41A0;   // 32 B active mediaKey
const HS_DER     = 0x007E4200;   // 128 B derived keys (iv 16 | cipher key 32 | mac key 32 | ref 32)
const HS_MAC     = 0x007E4280;   // 32 B hmac scratch
const HS_HASH    = 0x007E42A0;   // 32 B sha256 scratch
const HS_INFO    = 0x007E42C0;   // 32 B hkdf info
const HS_FB      = 0x007E4300;   // 64 B fallback CDN base url (https://mmg.whatsapp.net)
const HS_NUM     = 0x007E4340;   // 64 B number scratch
const HS_C0      = 0x007E4400;   // pb cursors: 0 HistorySync, 1 Conversation, 2 HistorySyncMsg, 3 WebMessageInfo, 4 key, 5 misc
const HS_C1      = 0x007E4440;
const HS_C2      = 0x007E4480;
const HS_C3      = 0x007E44C0;
const HS_C4      = 0x007E4500;
const HS_C5      = 0x007E4540;
const AX_RF      = 0x007E4800;   // 2 KiB staged snapshot ExternalBlobReference (RS #479 A2): +0 mediaKey 32, +32 fileSha256 32, +64 fileEncSha256 32, +96 directPath length, +128 directPath
const AX_RF_DP   = 0x007E4880;   // directPath bytes of AX_RF (<= 1920)
const AX_C_SNAPMS = 0x007E4600;  // A2: wall-clock budget (ms) of one snapshot verification (RUSTSALE_WA_APPSTATE_SNAP_MS, default AX_SNAP_MS)
const HS_SDP     = 0x007E5000;   // 4 KiB staged directPath
const HS_ADP     = 0x007E6000;   // 4 KiB active directPath
const HS_REQ     = 0x007E7000;   // 4 KiB GET request head
const HS_RSP     = 0x007E8000;   // 16 KiB response head
const HS_RSP_CAP = 0x00004000;
const HS_INL     = 0x007F0000;   // 64 KiB staged inline bootstrap payload (zlib)
const HS_INL_CAP = 0x00010000;
const HS_IVP     = 0x01800000;   // 16 B: iv written in front of the downloaded blob (the MAC covers iv||ciphertext)
const HS_ENC     = 0x01800010;   // downloaded enc||mac (<= 6 MiB)
const HS_ENC_CAP = 0x00600000;
const HS_RAW     = 0x01800000;   // inflated HistorySync (<= 16 MiB), overlays HS_ENC once the download was decrypted
const HS_RAW_CAP = 0x01000000;
const HS_DEC     = 0x02A00000;   // decrypted (compressed) HistorySync (<= 6 MiB)
const HS_DEC_CAP = 0x00600000;
const HS_END_MEM = 0x03000000;

// ---- RS #432: queued outbound reactions (conversationNetwork.setReaction), 1:1 chats only ----
// Ring of 8 slots x 512 B in the free window 0x7E1000..0x7E1FFF.
//   +0 state (0 free, 1 pending, 2 in flight, 3 reserved by the RPC handler)  +8 attempt  +16 fromMe (target sent by us)
//   +24 senderTimestampMs  +32 thread len  +40 provider message id len  +48 emoji len (0 = remove)  +56 not-before (monotonic ms)
//   +128 thread jid[127]  +256 provider message id[127]  +384 emoji[64]
const RX_RING    = 0x007E1000;
const RX_SLOT_SZ = 512;
const RX_SLOTS   = 8;
const RX_CUR     = 0x007E2000;   // address of the slot in flight (0 = none)
const RX_OUTL    = 0x007E2008;   // length of the reactions JSON in RX_OUT (0 = none)
const RX_ACC     = 0x007E2010;   // account id of the setReaction in progress (set by the RPC handler)
const RX_OUT     = 0x007E2100;   // reactions JSON of the last setReaction reply
const RX_OUT_CAP = 3328;
const RX_PW3     = 0x007E2F00;   // 16 B protobuf writer ctx (reactionMessage body)

// ---- RS #465: wa-worker diagnostic log (inside the free gap L_POLL .. L_REQ) ----
const L_DLG      = 0x004A2000;   // 4 KiB: one diagnostic-log line under construction
const L_DLP      = 0x004A3000;   // 4 KiB: <data>/logs/wa-worker.log (NUL-terminated); the rotated name ".1" sits at +2048
const L_DLS      = 0x004A4000;   // 256 B: diagnostic-log state words (see wa_dlog.wl)

// ---- RS #479: WhatsApp app-state sync (wa_astate.wl); 0x007EC000..0x007EFFFF (free window between HS_RSP and HS_INL) ----
const AS_OWN     = 0x007EC000;   // 1 while the stanza being decoded comes from an own device (set by node_message, cleared after the decrypt loop)
const AS_NKEY    = 0x007EC008;   // keys stored over the lifetime of the process (diagnostic)
const AS_NREJ    = 0x007EC010;   // key shares rejected (not from an own device)
const AS_NBAD    = 0x007EC018;   // keys of a share dropped as malformed (diagnostic)
const AS_KBP     = 0x007EC020;   // context: address of the 160 B mutation-key block in use (0 = AS_KEYS)
const AS_SCP     = 0x007EC028;   // context: scratch span sp_mk(off, cap) in use (0 = AS_SCR / AS_SCR_CAP)
const AS_CUR0    = 0x007EC040;   // 3 x 64 B protobuf cursors
const AS_CUR1    = 0x007EC080;
const AS_CUR2    = 0x007EC0C0;
const AS_KEYS    = 0x007EC100;   // 160 B expanded mutation keys (kb) of the current operation
const AS_LTHB    = 0x007EC200;   // 128 B expanded LTHash item
const AS_INFO    = 0x007EC300;   // 32 B hkdf info copy
const AS_KCMP    = 0x007EC340;   // 32 B stored key data read back for the "already known" comparison
const AS_KTAB    = 0x007EC400;   // parsed key table: AS_KMAX entries of AS_KESZ bytes: +0 id len, +8 data len, +16 id[<=32], +64 data[32]
const AS_KMAX    = 32;           // keys taken from one share (the phone sends a handful)
const AS_KESZ    = 192;
const AS_KIDMAX  = 32;           // key ids are 6 bytes in practice
const AS_KDLEN   = 32;           // key data is a 32-byte secret
const AS_SCR     = 0x007EE000;   // 8 KiB default scratch for the MAC builders
const AS_SCR_CAP = 0x00002000;

// RS #478: db_ingest_msg result for a channel message skipped because the database predates kind 'newsletter' (not an error)
const NLS_RC = -90;

// RS #479 phase 2 (A1): app-state sync engine (wa_astate_sync.wl). State words + small buffers in the free KiB 0x007EDC00..0x007EDFFF.
const AX_ST      = 0x007EDC00;   // 0 idle, 1 waiting for the IQ answer
const AX_DL      = 0x007EDC08;   // deadline of the IQ in flight (monotonic ms)
const AX_NEXT    = 0x007EDC10;   // earliest time of the next collection query (monotonic ms)
const AX_IQN     = 0x007EDC18;   // iq counter
const AX_IQL     = 0x007EDC20;   // length of AX_IQID
const AX_WARM    = 0x007EDC28;   // 1 once the post-connect warm-up was armed
const AX_CI      = 0x007EDC30;   // collection index (0..4) of the query in flight
const AX_FAIL    = 0x007EDC38;   // bitmask of collections given up for this boot (bad MAC, snapshot needed, version gap)
const AX_WANT    = 0x007EDC40;   // bitmask of collections to fetch
const AX_CFG_OK  = 0x007EDC48;   // 1 once the env config was read
const AX_C_OFF   = 0x007EDC50;   // 1 = disabled (RUSTSALE_WA_APPSTATE_SYNC=0)
const AX_C_WARM  = 0x007EDC58;   // ms to wait after (re)connect before the first query
const AX_C_GAP   = 0x007EDC60;   // ms between two queries
const AX_CHG     = 0x007EDC68;   // CRM rows changed by the answer being processed
const AX_NMUT    = 0x007EDC70;   // mutations verified over the lifetime of the process (diagnostic)
const AX_NPAT    = 0x007EDC78;   // patches committed over the lifetime of the process (diagnostic)
const AX_NSKIP   = 0x007EDC80;   // apply statements the database refused (old schema ...), skipped
const AX_NAPP    = 0x007EDC88;   // mutations applied to the CRM over the lifetime of the process
const AX_C_RTRY  = 0x007EDC90;   // A2: ms before a transient snapshot download failure is retried (RUSTSALE_WA_APPSTATE_RETRY_MS, default 120000)
const AX_NARC    = 0x007EDCA0;   // reserved (unused since archive writes directly to channel_conversations.status)
const AX_ACC     = 0x007EDC98;   // account id of the answer being processed
const AX_NML     = 0x007EDCA8;   // length of the collection name at AX_NAME
const AX_ARCD    = 0x007EDCB0;   // reserved (unused)
const AX_SNP     = 0x007EDCB8;   // A2: 1 = a snapshot reference is staged at AX_RF (downloaded by ax_tick), 0 none
const AX_VSTR    = 0x007EDCC0;   // 32 B decimal version of the request
const AX_NSNAP   = 0x007EDCE0;   // A2: snapshots applied over the lifetime of the process (diagnostic)
const AX_SREC    = 0x007EDCE8;   // A2: records of the snapshot being applied / last applied (read by dl_as_snap)
const AX_SRETRY  = 0x007EDCF0;   // A2: transient snapshot download failures this boot (bounded)
const AX_SOWN    = 0x007EDCF8;   // A2: 1 once the owner check of the appstate state was done for this connection
const AX_IQID    = 0x007EDD00;   // 32 B iq id
const AX_PREV    = 0x007EDD20;   // 32 B previous value MAC of an index
const AX_IDX     = 0x007EDD40;   // 32 B index MAC of the mutation
const AX_VAL     = 0x007EDD60;   // 32 B value MAC of the mutation
const AX_H       = 0x007EDD80;   // 128 B LTHash of the collection being processed
const AX_ACT     = 0x007EDE00;   // 64 B apply request: +0 kind (1 mute 2 pin 3 archive 4 contact) +8 flag +16 ts ms +24 jid span +32 name span
const AX_CUR3    = 0x007EDE40;   // 64 B protobuf cursor (patch / mutation loop)
const AX_CUR4    = 0x007EDE80;   // 64 B protobuf cursor
const AX_NAME    = 0x007EDEC0;   // 32 B collection name of the query in flight
const AX_KD      = 0x007EDEE0;   // 32 B key data of the patch (cleared after the expansion)
const AX_HEXB    = 0x007EDF00;   // 256 B hex text scratch of the database side
// big overlay = L_WC (64 KiB, login / connect scratch, idle while online and never used by the sync at the same time)
const AX_HB      = 0x00470000;   // 16 KiB head of the patch MAC: snapshotMAC (32 B) + the value-MAC tail of every mutation
const AX_HB_CAP  = 0x00004000;
const AX_SC      = 0x00474000;   // 24 KiB scratch of the MAC builders
const AX_SC_CAP  = 0x00006000;
const AX_PT      = 0x0047A000;   // 24 KiB decrypted SyncActionData of the mutation
const AX_BLOB_MAX = 20000;       // largest value blob handled
const AX_MUT_MAX = 511;          // mutations of one patch ((AX_HB_CAP - 32) / 32)

// ---- RS #529: conversationNetwork.downloadWhatsappMedia (wa_media_dl.wl / wa_meddb.wl). Free window 0x004B0000..0x004BFFFF (the worker owns 0x400000..0x4FFFFF). ----
const MW_AID     = 0x004B0000;   // attachment id of the request in progress
const MW_FL      = 0x004B0008;   // bit0 media key, bit1 file_sha256, bit2 file_enc_sha256 present (decoded)
const MW_KIND    = 0x004B0010;   // 1 image 2 video 3 audio 4 document (HKDF info table)
const MW_TOT     = 0x004B0018;   // downloaded enc||mac length
const MW_PLEN    = 0x004B0020;   // plaintext length
const MW_PL      = 0x004B0028;   // length of the final spool path at MW_P1
const MW_TL      = 0x004B0030;   // length of the temporary spool path at MW_P2
const MW_SZ      = 0x004B0038;   // size_bytes column (declared by the sender, informative)
const MW_LPL     = 0x004B0040;   // length of local_path column at MW_LP (0 = none)
const MW_MIL     = 0x004B0048;   // length of the mime type at MW_MIME
const MW_TYL     = 0x004B0050;   // length of attachment_type at MW_TYPE
const MW_KBL     = 0x004B0058;   // byte length of media_key text at MW_KB
const MW_SBL     = 0x004B0060;   // byte length of file_sha256 text at MW_SB
const MW_EBL     = 0x004B0068;   // byte length of file_enc_sha256 text at MW_EB
const MW_KB      = 0x004B1000;   // 128 B media_key (base64 text from metadata_json)
const MW_SB      = 0x004B1080;   // 128 B file_sha256 (base64 text)
const MW_EB      = 0x004B1100;   // 128 B file_enc_sha256 (base64 text)
const MW_MIME    = 0x004B1200;   // 256 B mime type
const MW_TYPE    = 0x004B1300;   // 64 B attachment_type
const MW_LP      = 0x004B1400;   // 2 KiB local_path column
const MW_P1      = 0x004B2000;   // 4 KiB final spool path (NUL-terminated)
const MW_P2      = 0x004B3000;   // 4 KiB temporary spool path (NUL-terminated)
const MW_ENC_CAP = 0x0320001A;   // largest enc||mac body accepted (50 MiB plaintext + 16 B PKCS#7 + 10 B MAC): iv (16) + body fit inside MB_ENC..MB_END (51 MiB)
const MW_MS      = 120000;       // download deadline (ms)

// ---- RS #724: copies for our own devices under the account's LID (wa_outbox.wl) and answers to retry receipts (wa_retry.wl).
// Free windows 0x004B4000..0x004BFFFF and 0x004C0000..0x004FFFFF (the worker owns 0x400000..0x4FFFFF). ----
const MD_OTRY    = 0x004B4000;   // 1 once the job asked for the prekeys of our own devices (one request per job at most)
const MD_OCD     = 0x004B4008;   // monotonic ms until which a failed request for our own devices is not repeated
const MD_ALTJ    = 0x004B4040;   // 64 B: one of our own devices under the account's other address (phone number <-> LID)
const MD_OCD_MS  = 600000;       // 10 min between two failed requests for our own devices
const MD_OWN_MS  = 5000;         // the contact's message waits at most this long for the prekeys of our own devices

// Incoming <receipt type="retry"> responder (wa_retry.wl / wa_retdb.wl) inside 0x004B4100..0x004CBFFF.
const RR_ST      = 0x004B4100;   // 0 idle, 1 waiting for rt-pk IQ, 2 prekey answer ready
const RR_DL      = 0x004B4108;   // monotonic ms deadline of rt-pk IQ
const RR_IQN     = 0x004B4110;   // rt-pk IQ counter
const RR_IQL     = 0x004B4118;   // length of RR_IQID
const RR_QH      = 0x004B4120;   // retry queue head (0..63)
const RR_QT      = 0x004B4128;   // retry queue tail (0..63)
const RR_QN      = 0x004B4130;   // retry queue count (0..64)
const RR_CNXT    = 0x004B4138;   // next cap ring slot
const RR_MNXT    = 0x004B4140;   // next recent-mto slot
const RR_SESS_AL = 0x004B4148;   // length of RR_SESS_ADDR
const RR_MKL     = 0x004B4150;   // length of RR_MK_B (base64 media_key)
const RR_SHL     = 0x004B4158;   // length of RR_SH_B (base64 file_sha256)
const RR_ESL     = 0x004B4160;   // length of RR_ES_B (base64 file_enc_sha256)
const RR_DPL     = 0x004B4168;   // length of RR_DP_B (direct_path)
const RR_MFLEN   = 0x004B4170;   // media file_length from metadata_json
const RR_LIDMAP  = 0x004B4178;   // 1 when whatsapp_lid_pn_mappings matched requester to thread
const RR_GPART   = 0x004B4180;   // 1 when conversation_participants matched group requester
const RR_IQID    = 0x004B41A0;   // 32 B IQ id ("rt-pk-<N>")
const RR_BNDL    = 0x004B4200;   // 256 B parsed prekey bundle (same layout as OB_BNDL)
const RR_SESS_ADDR = 0x004B4300; // 64 B canonical Signal session address of active retry
const RR_CAN     = 0x004B4340;   // 64 B bare/canon scratch 1
const RR_CAN2    = 0x004B4380;   // 64 B bare/canon scratch 2
const RR_KEYB    = 0x004B43C0;   // 64 B sender-key distribution marker key ("d:" + addr)
const RR_IDB     = 0x004B4400;   // 32 B stored identity key scratch
const RR_DSM     = 0x004B4420;   // 96 B DSM destinationJid scratch
const RR_DSML    = 0x004B4480;   // length of RR_DSM
const RR_MK_B    = 0x004B4500;   // 128 B base64 media_key
const RR_SH_B    = 0x004B4580;   // 128 B base64 file_sha256
const RR_ES_B    = 0x004B4600;   // 128 B base64 file_enc_sha256
const RR_DP_B    = 0x004B4700;   // 2048 B direct_path (0x4B4700..0x4B4EFF)
const RR_CAP     = 0x004B6000;   // 256 x 16 B per-(pmid, device) resend counter ring (4 KiB)
const RR_CAP_N   = 256;
const RR_MTO     = 0x004B7000;   // 64 x 128 B recent outbound 1:1 (pmid -> bare mto) cache (8 KiB)
const RR_MTO_N   = 64;
const RR_ACTIVE  = 0x004BA000;   // 1024 B currently active retry item (same layout as RR_Q slot)
const RR_Q       = 0x004BC000;   // 64 x 1024 B incoming retry queue (64 KiB: 0x4BC000..0x4CBFFF)
const RR_QCAP    = 64;
const RR_QSZ     = 1024;
const RR_PK_MS   = 10000;        // timeout (ms) for a retry prekey fetch IQ

// ---- RS #727: streaming outbound media encryption + upload (64 KiB chunks, 0 extra pages above WB_END) ----
// Free window 0x004CC000..0x004FFFFF (208 KiB inside worker-owned 0x00400000..0x004FFFFF).
const OB_SSEQ    = 0x004CC000;   // monotonic sequence counter for .wa-enc-<pid>-<seq>.tmp
const OB_SPTL    = 0x004CC008;   // byte length of active temp encrypted file path at OB_SPT (0 = none)
const OB_SPT     = 0x004CD000;   // 4 KiB: <dataDir>/attachments-spool/.wa-enc-<pid>-<seq>.tmp (NUL-terminated)
const OB_SDIR    = 0x004CE000;   // 4 KiB: <dataDir>/attachments-spool (NUL-terminated)
const OB_SBUF_I  = 0x004D0000;   // 64 KiB streaming plaintext / upload read chunk buffer (0x004D0000..0x004DFFFF)
const OB_SCHUNK  = 65536;        // 64 KiB streaming chunk size
const OB_CAP_MEDIA = 16777216;   // 16 MiB outbound cap for image (1), video (2), audio (3)
const OB_CAP_DOC   = 104857600;  // 100 MiB outbound cap for document (4)
