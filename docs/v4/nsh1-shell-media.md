# RS-V4 #184 (NSH-1): shell commands, attachments and QR images in TSX

Draft. Branch `feat/rsv4-184-shell-media-tsx`, on top of #311 (`feat/rsv4-184-nsh-apis`).

## 1. Settings shell commands

| Command | Now | Falls back to native when |
|---|---|---|
| `Settings.notifications` / `updateNotifications` | `settings.notifications` / `settings.updateNotifications` (#303) + `shellNotifications` signal | the worker has no `settings.tray` |
| `Settings.tray` / `setCloseToTray` / `setDoNotDisturb` | `settings.tray` / `setCloseToTray` / `setDoNotDisturb` (#303) + `shellTray` signal | same probe |
| `Settings.autostart` / `setAutostart` | `autostartState` / `setAutostart` of `gapShims.ts` | never (no worker op) |

- `stores/shellSettings.ts` holds the signals. The signal moves **after** the database write succeeded; a failed write leaves it as it was. `setDoNotDisturb` emits the local event `tray-dnd-changed` when the value really changed. `shouldHideOnClose()` replaces native `should_hide_on_close`.
- `updateNotifications` sends all four booleans (the op requires them); a member the caller omits is read from the stored value.
- The shell group has its own probe (`settings.tray`), so a binary with only currency/language still serves those and keeps these 5 on the native core.
- `SettingsScreen.tsx` no longer imports `Host`, and uses no `Desktop.*`/`Host.*`.

## 2. Attachments (`stores/mediaSpool.ts`)

No base64 crosses NDJSON (request line cap 512 KiB). The shell does the file work, the engine only sees paths.

1. `Picker.pickFiles` / `Clipboard.readImage` give bytes. They are written to `<dataDir>/attachment-spool/<uuid>.<ext>` (singular, flat; nothing of the picked name reaches the path except a sanitised extension). This is the folder the engine's `media_spool` validates and sweeps for orphans at start (PR #326).
2. `conversationNetwork.stageAttachmentPaths { conversationId, paths }` copies them into the engine's own `stage-<hex>.dat` files and unlinks the inputs itself (RAII guard); the shell also removes its copy in `finally`, success or not (a missing file counts as removed).
3. `discardStagedAttachment` -> `conversationNetwork.discardStagedAttachment { stagedAttachmentId }`; `downloadAttachment` -> `conversationNetwork.downloadAttachment { attachmentId }`.
4. Showing an image: the engine answers a `localPath` (`downloadAttachment`, or `stagedAttachmentInfo { stagedAttachmentId }` for a `stage-<32 hex>` id). TSX checks it is a regular file strictly inside `<dataDir>/attachments-spool` (no `..`, no symlink: `fs/promises` has no `realpath`), reads it, sniffs the type from the first bytes and builds the `data:` URL itself (cap 15 MiB, as `MAX_MEDIA_DATA_URL_BYTES`).

**Two folders, on purpose.** `attachment-spool` (singular) is where the shell WRITES picked/pasted input. `attachments-spool` (plural, `stager.root()`, `crates/rustsale-core/src/lib.rs`, `gapShims.spoolDir`) holds the engine's stored media and is only READ by the shell.

Limits (NSH 0.8 `writeFile` takes at most 8 MiB and cannot append): picked file or pasted image up to **8 MiB** (native took 50 MiB / 10 MiB); max 10 files per pick; the clipboard image must be a PNG. Larger input is refused with a sentence.

## 3. QR images

- Zalo `zalo-qr-code` with `qr_path`: `qrPngDataUrl(path)`; an event that still carries `image_base64` keeps working as the fallback.
- WhatsApp: `conversationNetwork.whatsappQrPngPath { qrRaw }` -> `{ qrPath }`; `whatsappQrImage(qrRaw)` reads it. If the op fails, the dialog shows the raw code text (`settings-wa-qr-raw`) instead of an image; there is no native fallback and no base64 over NDJSON.
- The PNG must be directly in `<dataDir>/qr-spool`, name `[A-Za-z0-9._-]{1,128}.png`, not a symlink, within 1 MiB, with the PNG signature.

## 4. Capabilities (`app/nsh.json`, `check-capabilities.ts`)

Least privilege, matching PR #326: `fs.write` = `attachment-spool`, `exports`, `import-spool`. `fs.read` = those plus `attachments-spool` and `qr-spool` (read-only: no write grant). `clipboard: true`, `picker: true`. The guard allow-lists exactly these and refuses sub folders such as `attachment-spool/incoming` and any write to `attachments-spool` or `qr-spool`.

## 5. Not done here / assumptions

- The 5 engine ops are in PR #326 (not in `v4/main` yet): `conversationNetwork.{stageAttachmentPaths, discardStagedAttachment, downloadAttachment, stagedAttachmentInfo, whatsappQrPngPath}`; argument and reply shapes follow its contract comment (`issues/184#issuecomment-7665293435`; `whatsappQrPngPath` answers `{ qrPath }`). Until #326 merges, the attachment buttons in `ConversationScreen` get an unknown-op error from the engine.
- `ConversationScreen` now calls `mediaSpool.ts` for `pickAndStageAttachments`, `stageClipboardImageFromSystem`, `discardStagedAttachment`, `downloadAttachment`, `attachmentMediaDataUrl` and `readStagedImageDataUrl` (the data folder is `importDataDir()`). `engineBridge.ts` and `core.ts` (PR #325) are untouched here.
- Not run locally: `nsh check`/`nsh test` (`app/nsh.json` still has `"rust"`), a type check. `bun test scripts/v4/nsh-capabilities` passes (31).
- Unverified on a real host: the form of `Clipboard.readImage().url` (a non-`data:` URL goes through `fetch`), `Buffer`/`crypto.randomUUID` in the NSH runtime.
