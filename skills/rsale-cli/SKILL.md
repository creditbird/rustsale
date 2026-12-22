---
name: rsale-cli
description: Use when reading or acting on RSale CRM data (accounts, inbox, chat, leads, campaigns, Zalo/WhatsApp/Telegram/Facebook) from the terminal.
---
# rsale-cli

Run: `rsale-cli --json --compact --fields id,name,status --limit 20 <group> <cmd> [flags]`
Always pass `--compact` and `--fields` (only the keys you need); lists default to `--limit 20`. Errors exit 1/2.

Groups (`rsale-cli <group> --help` for flags):
- status, token, auth: health, tokens, Zalo/WA/TG QR, `telegram-phone`, `telegram-code`, `telegram-password` (`RSALE_TG_PASSWORD` or stdin, never `--password`), disconnect
- accounts: list (`--channel`, `--status`), pause, resume, set-default, set-label (`--color`), set-proxy (`<url|none>`), health
- inbox, chat: list/unread (`--channel`, `--account-id`), timeline, read, send, send-file, react, pin, recall, forward, search, start, mute
- leads: list, get, create, update, delete, import/export (.csv/.xlsx)
- categories, contacts, deals: tag, link, pipeline stages
- campaigns, templates, outreach: bulk send, quick replies, history
- maps, ai, facebook: scrape jobs, AI proposals, FB accounts/pages/posts/comments
- smtp, dashboard, settings, license: email servers, summary, config, status
- backup, restore: .rsbak

Writes (send, delete, import, account pause/proxy) change real data: confirm first.
