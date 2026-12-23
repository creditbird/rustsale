---
name: rsale-cli
description: Use when reading or acting on RSale CRM data (accounts, inbox, chat, leads, campaigns, Zalo/WhatsApp/Telegram/Email/Facebook) from the terminal.
---
# rsale-cli

Run: `rsale-cli --json --compact --fields id,name,status --limit 20 <group> <cmd> [flags]`
Always pass `--compact` and `--fields` (only the keys you need); lists default to `--limit 20`. Errors exit 1/2.

Groups (`rsale-cli <group> --help` for flags):
- status, token, auth: health, tokens, Zalo/WA/TG QR, `telegram-phone`, `telegram-code`, `telegram-password` (`RSALE_TG_PASSWORD` or stdin, never `--password`), disconnect
- accounts: list (`--channel`, `--status`), pause, resume, set-default, set-label (`--color`), set-proxy (`<url|none>`), test-proxy (`--id`, `--proxy`), health
- inbox, chat: list/unread (`--channel`, `--account-id`), timeline, read, send (`--conversation-id`, `--subject`, `--cc`), send-file, react, pin, recall, forward, search, start (`--channel email --target --subject --cc`), mute
- leads: list, get, create, update, delete, import/export (.csv/.xlsx)
- categories, contacts, deals: tag, link, pipeline stages
- campaigns, templates, outreach: bulk send (`--account-ids <csv> --strategy round_robin|sticky` on `zalo-start`, `whatsapp-start`, `email-send`, `campaigns start`), quick replies, history
- maps, ai, facebook: scrape jobs, AI proposals, FB accounts/pages/posts/comments
- email, smtp: list, create, update, test, delete, sync, `oauth-start` (`--provider google|microsoft`), `oauth-cancel` (`--attempt-id`) (SMTP+IMAP; `RSALE_EMAIL_PASSWORD` or `--password-stdin`, never `--password` on `email`)
- dashboard, settings, license: summary, config, status
- backup, restore: .rsbak

Writes (send, delete, import, account pause/proxy) change real data: confirm first.
