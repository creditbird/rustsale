# RS #474 — Zalo 1-1 catch-up re-ask + diagnostic log

## Why
After the app was off, 1-1 messages typed on the phone did not show up on the next start. The `user_msg` checkpoint can already be at or past the offline window's first id, so
the checkpoint-based 510 request returns nothing. Which of the possible causes applies is decided from the real log, not guessed.

## Re-ask (fallback)
- Start-up catch-up still reads the `user_msg` checkpoint and sends 510 with `lastId = checkpoint`.
- When that chain ends (empty page, same last id, id <= checkpoint, or the page cap), the 1-1 stream sends **one** extra 510 with `lastId = null` per connect (the server then returns its newest page).
- The stop rule is unchanged: stop at any id `<= checkpoint`. The checkpoint is max-only and never moves backwards.
- Page cap per stream: `RUSTSALE_ZALO_CATCHUP_MAX_PAGES` (default 5, clamped 1..20).

## Log `<data-dir>/logs/zalo-worker.log`
Same pattern as `wa-worker.log` (see `rul-core/wa/README.md`): `t=<epoch ms> ev=<stage> key=value ...`, mode 0600, directory 0700.
- Stages: `log_start`, `ws` (first 300 frames per run, only cmds 510/511/610/611), `cu_req`, `cu_resp`, `cu_fallback`, `cu_stop`.
- `cu_req`: stream, page, whether it is the fallback, masked `last` (`***` + last 4 chars, or `none`) and its length.
- `cu_resp`: `msgs`, `gmsgs`, `more`, `next`, `hasla`, `lalen`, masked `la` (lastActionId), `la_cmp` / `last_cmp` (compare vs the id sent / checkpoint), `dn` (node size).
- `cu_stop`: `why` = `empty | same_last | le_checkpoint | max_pages`.
- Never logged: message text, names, full ids, keys, cookies.
- Size: `RUSTSALE_ZALO_LOG_MAX` bytes per file (default 2 MiB, clamped 4 KiB..8 MiB); at the limit the file is renamed to `zalo-worker.log.1`. A failed write is dropped and counted (`dropped=`).
- Tests: `tests/zalo_catchup_rs474.test.ts` (red on the old binary, green on the new one).
