# RSale v4 — Design System (app/, NSH TSX)

Source of truth for the Conversation screen and the shell. Introduced by RS #494. Code wins over this doc; if they disagree, fix the doc in the same PR.

## 1. Foundations

- **Colour tokens:** only `token("…")` / Tailwind classes from `app/theme.json` (`app`, `panel`, `card`, `ink`, `ink-secondary`, `ink-tertiary`, `accent`, `success`, `danger`, `messenger`, `telegram`, `unread-pill`, …). No hex literals in screens. Light and dark must both be checked.
- **Grid:** spacing in multiples of 4px (8px for section gaps). Row heights 64–72px, header 56px, collapsed rail 64px, expanded sidebar 224px, inbox pane 320px.
- **Radii:** 8px controls and rows, 16px dialogs (`radius-dialog`), 18px bubbles (`radius-bubble`), 22px composer (`radius-composer`), full-round for avatars, badges and the send button.
- **Motion:** at most 150ms (`duration-150 ease-out`), never above 200ms (a static test blocks it). Respect `reduceMotion()`. No `backdropFilter` in `<List>` rows.
- **Interaction:** `cursor-pointer disabled:cursor-default`; Lucide icons with `Tooltip`; `IconButton` `h-7 w-7` or `h-8 w-8`; no thick focus ring on inputs and the composer.
- **NSH rules:** native primitives (`List`, `Popover`, `computed`); no per-row signals inside `<List>`; `<Each key={…}>`; no new Rust.

## 2. Sidebar (`Shell.tsx`, `stores/nav.ts` → `NAV_GROUPS`)

- Three groups with small headings: **Bán hàng**, **Hội thoại & kênh**, **Công cụ**. Cài đặt is pinned at the bottom.
- Collapse button → 64px icon rail; state persisted via `stores/uiPrefs.ts` (`rs.ui.sidebarCollapsed`).
- "Hội thoại" shows the total unread count badge (`badgeText`, `99+` cap).

## 3. Inbox row (2 lines, 64–72px)

- Line 1: bold name · time on the right. Line 2: one-line preview · unread badge on the right.
- **Channel icon sits on the avatar corner** (`ChannelBadge variant="corner"`). A text channel chip that takes its own row is **forbidden**.
- A merged multi-channel conversation shows the icon of the channel of the **LAST message**.
- Hover actions (pin, mute, mark read) replace the time column, absolutely positioned over a fixed trailing slot; they never overlap text.
- "Đã ghim" is a thin collapsible heading without background. "Hộp thư" title and conversation count share ONE line; list top to first row ≤140px.
- Order: pinned first, then `lastMessageAt DESC`; `markRead` must not jump the scroll.

## 4. Channel icons (`ChannelBadge`, `stores/channelRegistry.ts`)

One shared component serves the inbox, the chat header and merged-conversation chips. 16px glyph with a 2px ring in the theme background colour.

| Channel | Colour | Icon |
|---|---|---|
| Zalo | accent (blue) | `channel-zalo` |
| WhatsApp | success (green) | `channel-whatsapp` |
| Messenger | gradient messenger → accent | `zap` |
| Telegram | telegram (light blue) | `send` |
| Email | ink-tertiary (grey) | `mail` |

Adding a channel = add a `glyph` style in `channelRegistry.ts` plus an assertion in `MolIssue494ConversationWave2.test.tsx` (each channel must render its own `channel-glyph-<key>`).

## 4b. Inbox platform filter (RS #510)

- One **Nền tảng** button (`inbox-channel-filter`, 32px) sits in the search row, right of the search box. It does not go in the tab row: that row is 288px and a 24px button there clips "Nhóm" once a count reads 99+ (#488 N1).
- It opens a native `Popover` (`inbox-channel-popup`): one `Checkbox` row per platform (`inbox-channel-<id>`) with the channel icon, its name and its unread count (never narrowed by the filter), plus **Chọn tất cả** and **Bỏ chọn**. Ticking keeps the popover open; Esc or a press outside closes it.
- 1 platform: the button shows that channel's icon and a dot. 2+ platforms: the filter icon and a number badge. A chip with an "x" (`inbox-channel-chip`) under the tabs clears it. Nothing ticked means every platform.
- The selection is ANDed with the tab (`channel IN (...)` in `pageInbox`), the tab counts follow it, and it is saved as a JSON array in Storage key `rs.ui.inboxChannels` (never the message DB). With platforms selected the worker counts them too (`conversations.inboxCounts` takes `channels`, RS #517: one SQL call, no 1,500-row ceiling); a binary from before #517, `-104` and `-102` fall back to the host count over the slices. Ticking EVERY listed platform ("Chọn tất cả") is not a filter (RS #517 N3): the ticks stay, but the button badge/dot, the chip, the list, the counts and the empty state read as unfiltered (`effectiveChannels`). The counts load once when the screen opens (the debounced count after the inbox loads), not twice (N2).
- Telegram is listed only when a Telegram channel or conversation exists. Tests: `MolIssue510PlatformFilter.test.tsx` (1–4 platforms × 4 tabs, persistence, P99 < 50 ms).

## 5. Chat header (56px)

Avatar · name · small channel icon · sub-line (status or phone, `chatSubline`). No "N tin đã tải". Only 3 buttons: **Tìm**, **Thông tin khách** (right panel), **⋯**. Pin, mute, link, add customer and delete live in the ⋯ menu (`conv-more-btn` / `conv-more-menu`); delete is red only inside the menu and asks for confirmation.

## 6. Messages

- **Background:** doodle alpha ≤3% (`theme.json`, now 06 = 2.4%), or flat; toggle in Cài đặt (`rs.ui.chatPattern`).
- **Bubbles:** no channel chip when the conversation has a single channel (chips only for merged multi-channel). Messages from the same sender within 2 minutes (`CLUSTER_MAX_GAP_MS`) are grouped: joined corners (`CLUSTER_JOIN_RADIUS`), avatar and name on the first only. Date separators are sticky (`stickyHeaderIndices`, opaque pill) except the OLDEST one (`stickyDateSeparatorIndices`), so a pinned pill never covers the first bubble.
- **Composer (`ComposerBox`):** one rounded frame; attach, image, emoji and quick templates inside on the left; send button on the right (primary colour with text, grey when empty); auto-grows up to 6 lines (`COMPOSER_MAX_LINES`).

## 7. Shared components and helpers

`ChannelBadge` / `ChannelGlyph`, `ChatWallpaper`, `ComposerBox`, `MessageBubble`, `InboxFilterBar`, `LeadLinkActions` (`variant="dialogs"` for the ⋯ menu), `stores/uiPrefs.ts`, `stores/conversationAdv.ts` (`chatSubline`, `isClusterEnd`), `test/convMenu.ts` (open/close the ⋯ menu in tests).

## 8. Verifying UI changes

`cd app && nsh check && nsh test --trace <file>`; full suite `nsh test -j 2`. Test-process signals are not shared with the app engine: drive state through the UI. Take 1280×800 light and dark screenshots before and after.
