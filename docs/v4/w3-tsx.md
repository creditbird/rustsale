# W3-tsx (#175), slice 2: group members and managed accounts on the worker

Stacked on #274 (the three read ops of W3-rul slice 2, `rul-core-db.md` §14).

| Command (screens) | Worker op | Screens |
| --- | --- | --- |
| `ConversationNetwork.groupMembers(conversationId)` | `conversationNetwork.groupMembers` | `GroupMembersModal` |
| `ConversationNetwork.whatsappAccounts()` | `conversationNetwork.whatsappAccounts` | `SettingsScreen` (WhatsApp tab), `stores/whatsapp.ts` |
| `Zalo.accounts()` | `zalo.accounts` | `SettingsScreen` (Zalo tab), `OutreachScreen`, `LeadDetail` |

- Handlers: `app/stores/networkWorker.ts` (legacy positional arguments, v3 key names unchanged). `Zalo` is now exported
  by `coreBridge.ts`; the four screens above import `Zalo` / `ConversationNetwork` from it instead of `rustsale/native`.
- Wiring: `workerWire.ts` probes all three ops (`conversationNetwork.groupMembers {conversationId: 0}` answers `[]`,
  the other two take no argument; none writes). One missing op keeps the three on the native core.
- Not on the worker (need a live client, stay native until the engine sidecar #182): `Zalo.verifySession|reconnect|
  deleteSession|startQrLogin`, `ConversationNetwork.startWhatsappQr|cancelWhatsappQr|disconnectWhatsappAccount|
  forwardMessage|startDirect|importGroupMembers`.
- Not in this slice: outbox (`sendMessage`, `sendBatch`), `startDirect`, `forwardMessage`, `importGroupMembers`
  (no worker op yet).
- Tests: `app/NetworkWorker.test.ts` (4), `app/WorkerWire.test.ts` (probe group, 1 new test). Run in a copy of `app/`
  without `"rust"` with `nsh test --target tui <file>`: 4 + 19 + 12 (ConvWorker) passed. The screen tests of the four
  screens run in CI (job `nsh`); they still mock `rustsale/native`, which `coreBridge.ts` forwards to in legacy mode.
