# UI Baseline (RS-V4 #135)

Reference screenshots of three core screens captured for pixel-diff regression checks during the Rul core migration (`RUSTSALE_DEMO=1`, demo data only, `1280x800`). Active desktop UI runs on **NSH `v0.10.1` GTK 4** (Wave 1 Motion `150ms` + iOS Frosted Glass).

| Screen | Daylight | Midnight |
|---|---|---|
| Hội thoại (Conversation) | `conversation-light-1280x800.png` | `conversation-dark-1280x800.png` |
| Danh bạ (Contacts) | `contacts-light-1280x800.png` | `contacts-dark-1280x800.png` |
| Rule AI (Duyệt AI / AiApproval) | `ai_approval-light-1280x800.png` | `ai_approval-dark-1280x800.png` |

Captured headless with the GPUI rig (`app/shots/run.sh`), `RUSTSALE_DEMO=1`, demo data only, 1280x800.

```bash
docs/v4/ui-baseline/capture.sh /tmp/after      # re-shoot (use heavy-job on the shared box)
docs/v4/ui-baseline/compare.sh /tmp/after      # 0 differing pixels expected
```

Known limits of the baseline: the demo seed has no AI proposals, so Rule AI shows its empty state, and
the Conversation shot has no thread selected. The screens' populated states are covered by the
`nsh test` suites, not by this baseline. The X server on the dev box shows frames slowly, but the
shots are stable run to run (a second full capture compared with `compare.sh` gave 0 differing pixels on all 6).
