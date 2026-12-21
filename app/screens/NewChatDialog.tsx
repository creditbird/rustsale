import { effect, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Conversations, ConversationNetwork } from "../stores/coreBridge";
import { Button, ErrorState, Input, LoadingState, Modal, ROW } from "../ui";
import { accountLabel, parseDirectChat, type DirectChatAccount } from "../stores/inboxFilter";
import { startCore } from "../stores/core";
import { notify, report } from "../stores/toast";

export interface NewChatDialogProps {
  open: boolean;
  onClose: () => void;
  /** The chat was opened and its first message queued; the id is the conversation to show. */
  onStarted: (conversationId: number) => void;
}

/**
 * "Tin nhắn mới": opens a direct chat with a phone number or an id on a Zalo or WhatsApp account and queues
 * the first message in the core's outbox. The channel supervisor delivers it once the account is connected.
 */
export function NewChatDialog(props: NewChatDialogProps) {
  const accounts = signal<DirectChatAccount[]>([]);
  const loaded = signal(false);
  const failed = signal(false);
  const chosen = signal<number | null>(null);
  const target = signal("");
  const name = signal("");
  const message = signal("");
  const error = signal<string | null>(null);
  const busy = signal(false);

  const account = (): DirectChatAccount | null => accounts().find((a) => a.id === chosen()) ?? null;

  const load = async () => {
    try {
      // The screen mounts this dialog before the core is wired (`routeAll = false`): wait for it, or the read
      // fails with "no core wired" and shows a false error.
      await startCore();
      const rows = (await Conversations.directChatAccounts()) as DirectChatAccount[];
      accounts.set(rows);
      failed.set(false);
      if (rows.length === 1) chosen.set(rows[0].id);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    } finally {
      loaded.set(true);
    }
  };
  // The list is small and local: read it each time the dialog opens (accounts may have been added or
  // reconnected since), never while it is closed.
  effect(() => {
    if (!props.open) return;
    loaded.set(false);
    void load();
  });

  const submit = async () => {
    if (busy()) return;
    const parsed = parseDirectChat(account(), target(), name(), message());
    if (!parsed.ok) { error.set(parsed.error); return; }
    error.set(null);
    busy.set(true);
    try {
      const first = (await ConversationNetwork.startDirect(parsed.value)) as { conversationId: number };
      target.set("");
      name.set("");
      message.set("");
      notify("Đã mở cuộc trò chuyện. Tin đầu tiên sẽ gửi khi tài khoản kết nối.", "success");
      props.onStarted(first.conversationId);
    } catch (e) {
      // Nothing was opened: the form keeps what was typed so it can be corrected.
      report(e, { retry: () => { void submit(); } });
    } finally {
      busy.set(false);
    }
  };

  return (
    <Modal testID="new-chat-modal" open={props.open} title="Tin nhắn mới" onClose={props.onClose}>
      <View class="gap-3">
        <If when={!loaded()}><LoadingState rows={2} /></If>
        <If when={loaded() && failed() && accounts().length === 0}>
          <ErrorState message="Chưa tải được danh sách tài khoản nhắn tin." onRetry={() => { void load(); }} />
        </If>
        <If when={loaded() && !failed() && accounts().length === 0}>
          <Text testID="newchat-no-account" class="text-[13px] text-ink-secondary">
            Chưa có tài khoản Zalo, WhatsApp hoặc Telegram nào. Thêm tài khoản ở Cài đặt rồi quay lại.
          </Text>
        </If>
        <If when={accounts().length > 0}>
          <View class="gap-3">
            <View class="gap-1.5">
              <Text class="text-xs font-medium text-ink-secondary">Gửi từ tài khoản</Text>
              <View class="gap-0.5 rounded-[8px] bg-inset p-1">
                <Each of={accounts()} key={(a) => String(a.id)}>
                  {(a) => (
                    <Base
                      testID={`newchat-account-${a().id}`}
                      selected={chosen() === a().id}
                      accessibilityLabel={accountLabel(a())}
                      onPress={() => chosen.set(a().id)}
                      class={`flex-row items-center px-3 py-2 cursor-pointer disabled:cursor-default ${ROW}`}
                    >
                      <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">
                        {`${accountLabel(a())}${a().connectionStatus === "connected" ? "" : " (chưa kết nối)"}`}
                      </Text>
                    </Base>
                  )}
                </Each>
              </View>
              <If when={account() !== null && account()?.connectionStatus !== "connected"}>
                <Text testID="newchat-offline" class="text-xs text-ink-secondary">
                  Tài khoản này chưa kết nối: tin nằm trong hàng gửi và đi khi kết nối lại.
                </Text>
              </If>
            </View>
            <Input testID="newchat-target" autoFocus value={target()} onValue={(v) => target.set(v)} placeholder="Số điện thoại hoặc mã người nhận" />
            <Input testID="newchat-name" value={name()} onValue={(v) => name.set(v)} placeholder="Tên hiển thị (không bắt buộc)" />
            <Input testID="newchat-message" multiline value={message()} onValue={(v) => message.set(v)} placeholder="Tin nhắn đầu tiên" class="min-h-[84px] rounded-[8px] border border-edge bg-inset px-3 py-2 text-[13px] leading-[1.45] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-hairline focus:border-hairline" />
          </View>
        </If>
        <If when={error() !== null}><Text testID="newchat-error" class="text-[13px] text-danger">{error() ?? ""}</Text></If>
        <View class="flex-row justify-end gap-2">
          <Button testID="newchat-cancel" variant="ghost" label="Huỷ" onPress={props.onClose} />
          <Button testID="newchat-send" variant="primary" label={busy() ? "Đang mở…" : "Gửi"} disabled={busy() || accounts().length === 0} onPress={() => { void submit(); }} />
        </View>
      </View>
    </Modal>
  );
}
