# RustSale v4 — `rustsale-rul-worker` stdio protocol (v1, #157)

Status: **v1** from the #157 spike (PR #161), the Phase 2 boundary between the pure-TSX NSH app and the
Rul core. Generator: [`rul-core/conversations/src/worker.rs`](../../rul-core/conversations/src/worker.rs) →
`rul-core/src/rustsale_worker.rls` → `scripts/v4/build-rul-worker.sh`. Reference client:
[`rul-core/worker/conformance/worker.ts`](../../rul-core/worker/conformance/worker.ts) (conformance tests in the same
folder; the app's pooled client is P2-1, #166). Measurements:
[`spike-157-results.md`](spike-157-results.md).

## 1. Process and transport

- The app spawns one worker per pool slot. Example:
  `process.spawn("rustsale-rul-worker", [], { lines: true, stdin: "pipe" })`.
  `nsh.json` has **no `"rust"` field**. It grants
  `capabilities.process.execute: ["rustsale-rul-worker"]` (exact match; a bare name resolves
  through `PATH`).
- Transport: **NDJSON over stdin/stdout**, UTF-8, one JSON object per line ending in `\n`. A
  trailing `\r` is stripped, so CRLF senders work. There is no network port and no shared memory.
- stderr is not part of the protocol.
- The worker's working directory is the one the host gives it (NSH: the app's data dir). A relative
  `db.open` path is resolved against it. Pass absolute paths under the app data dir.

## 2. Messages

Request (app → worker):

```json
{"id": 7, "op": "leads.page", "args": {"h": 1, "query": {"sort": "name"}, "limit": 50}}
```

| Field | Rule |
|---|---|
| `id` | A number, string or `null`. It is copied back **verbatim** (raw JSON text, at most 128 bytes). Any other type, or a longer value, gets `-107`. |
| `op` | A string, required. Routing is described in §3. |
| `args` | An object, or absent (treated as `{}`). |

Response (worker → app), always one line per request line:

```json
{"id": 7, "ok": {"items": [...], "total": 400, "nextCursor": "..."}}
{"id": 7, "err": {"code": -104, "message": "unsupported op"}}
{"id": 7, "err": "Database query error: Query returned no rows"}
```

- `ok`: the op's result.
- `err` as an **object** `{code, message}`: a protocol or worker error (§4). `code` is negative.
- `err` as a **string**: an application (domain) error from the op. It is the legacy v3 message,
  the same text the RLFX `{"err":"…"}` path returns (`rul-core-db.md` §1).
- When the request line could not be read far enough to recover its `id`, the reply carries
  `"id": null` (invalid JSON, a missing or invalid `id`, or a line that is too long). The client
  treats these as stray lines; the pending call is not answered.

### Ordering and multiplexing

The worker is **single-threaded** and handles lines strictly in order, so replies come back in
request order. Clients still match replies **by `id`** and must not rely on the order.
Pipelining is allowed: many requests may be written before any reply is read. To serve requests
concurrently, run a **pool** of workers (§6).

## 3. Ops (spike set)

| `op` | Routed to | `args` | `ok` |
|---|---|---|---|
| `ping` | answered by the read loop | — | `"pong"` |
| `conv.normalize` | `rustsale_conv_normalize` body (dispatches on `args.channel`) | normalizer request (`CONVERSATIONS.md`) | normalized object |
| `db.open` / `db.close` / `db.info` | `db` entry (`rustsale_db_exec` body) | `{path, mode?: "rw"\|"ro"}` / `{h}` / `{h}` | `{"h": N}` / … |
| any other op | `crm` entry (`rustsale_crm_exec` body): `leads.page`, `leads.get`, `leads.create`, `leads.update`, `leads.updateStatus`, `leads.listAll`, `leads.owners`, `leads.validateCurrency`, `util.lower`, `util.likePattern` | as in `rul-core-db.md` §1 | as in `rul-core-db.md` |

For `db.*` and crm ops the worker builds `{"op":"<op>", …args members}` and hands it to the same
generated entry code as the C-ABI export, so results are byte-identical to the RLFX path. The C
exports themselves are not built into the worker. Phase 2 adds ops by adding entries in
`worker.rs`, not by changing the framing.

Database handles (`h`) belong to one worker process. They are lost when the worker restarts, so a
client must reopen after a restart (§5).

## 4. Errors and limits

| `err.code` | Message | When |
|---|---|---|
| `-100` | `invalid request` | The line is not valid JSON, is not an object, `op` is missing or not a string, `args` is not an object, or the op's own request validation failed. Also used for lines over the parser limit (≈ 512 KiB, see below). |
| `-102` | `reply larger than 1000000 bytes` | The op's result did not fit the 1,000,000-byte reply buffer. Nothing partial is sent. |
| `-103` | `request needs more scratch memory than allowed` | Module limit. |
| `-104` | `unsupported op` | Unknown `op`. |
| `-105` | `database error while writing the result` | Failure in the middle of a result set. |
| `-106` | `request line longer than 1048576 bytes` | The line exceeded the 1 MiB line buffer. The worker answers once (`"id": null`) and drops bytes up to the next `\n`. |
| `-107` | `id must be a number, string or null (max 128 bytes)` | Bad `id`. |

After any of these the worker **stays up** and keeps serving the next line.

Size limits (the smallest one wins):

| Limit | Value | Enforced by |
|---|---|---|
| Request line the JSON parser accepts | 524,288 B (`json_tape` `MAX_SRC_PARSE`) | worker → `-100` |
| Request line buffer | 1,048,576 B | worker → `-106` |
| Reply | 1,000,000 B | worker → `-102` |
| One stdout line the app receives | 8 MiB | NSH `lines: true` (never reached, because replies are ≤ 1 MB) |
| Pending (unflushed) stdin per child | 1 MiB | NSH: `write` throws `ERR_NSH_QUOTA_EXCEEDED`, and a single write of 1 MiB or more is always refused |
| Children per app | 32 | NSH |

**Client guard:** the reference client refuses requests whose encoded line is over
`MAX_REQUEST_BYTES = 512 KiB` (`REQUEST_TOO_LARGE`, nothing is sent), and maps the NSH quota error
to `STDIN_FULL`. Anything bigger (media, AI context, imports) must be **passed by file path** or
**paged** (cursor ops such as `leads.page`). It must not be inlined.

## 5. Lifecycle

- **Start:** spawn at app start (or lazily). Readiness is the first `ping` → `pong`.
- **Clean shutdown:** close stdin (`child.end()`). On EOF the worker exits with code `0`.
- **App exit or crash:** NSH kills the child's process group on teardown. If the app dies
  without teardown (SIGKILL), the worker's stdin reaches EOF and it exits at once. If a write
  fails because the reader is gone, it exits with code `3`. Both cases were verified
  (`rul-core/worker/conformance/lifecycle.sh`).
- **Worker crash:** every pending call is rejected (`WORKER_EXITED`) and the client respawns the
  worker. It allows at most `maxRestarts` (default 3) consecutive restarts without a successful
  reply in between, then gives up. State held by the worker (db handles) is gone, so the
  app reopens the database.
- **Idempotency:** a call rejected with `WORKER_EXITED` may or may not have run. Writes that must
  not run twice need an app-level idempotency key (Phase 2 issue).

## 6. Concurrency model

One worker serialises its requests, so concurrent callers queue behind each other. Throughput
scales by running **N worker processes** (a pool of separate processes, each with its own SQLite
connection; WAL allows concurrent readers and one writer). The spike measured roughly a 3×
throughput gain at 4–16 in flight with a pool, against a single worker
([results](spike-157-results.md)). Writes should go to one designated worker, or be retried on
`SQLITE_BUSY`; this is open for Phase 2.
