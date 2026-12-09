import { signal, Text, View } from "nsh";
import { ConversationActions, ConversationNetwork } from "../../stores/coreBridge";
import { Button, Modal } from "../../ui";
import { bodyOf, type TimelineMessage } from "../../stores/format";
import { buildDeleteConversationRequest, type InboxItem } from "../../stores/conversationAdv";
import { notify, report } from "../../stores/toast";

export interface DeleteConversationModalProps {
  open: () => boolean;
  item: () => InboxItem | null;
  onClose: () => void;
  onDeleted: (deletedKey: string) => void;
}

/** Confirmation dialog for deleting the active conversation from the local application database. */
export function DeleteConversationModal(props: DeleteConversationModalProps) {
  const deleting = signal(false);
  const error = signal<string | null>(null);

  const handleClose = () => {
    if (deleting()) return;
    error.set(null);
    props.onClose();
  };

  const confirmDelete = async () => {
    const target = props.item();
    if (!target || deleting()) return;
    const req = buildDeleteConversationRequest(target);
    if (!req.conversationId && !req.identityId && !req.leadId) {
      error.set("Không xác định được hội thoại cần xoá.");
      return;
    }
    deleting.set(true);
    error.set(null);
    try {
      await ConversationActions.deleteConversation(req);
      notify(`Đã xoá hội thoại "${target.title}".`, "success");
      props.onDeleted(target.key);
      props.onClose();
    } catch (e) {
      const f = report(e, { retry: () => { void confirmDelete(); } });
      error.set(f.message);
    } finally {
      deleting.set(false);
    }
  };

  return (
    <Modal
      testID="delete-conversation-modal"
      open={props.open()}
      title="Xoá hội thoại"
      onClose={handleClose}
    >
      <View class="gap-3">
        <Text class="text-[13px] text-ink">
          {`Bạn có chắc muốn xoá hội thoại với "${props.item()?.title ?? ""}"? Lịch sử tin nhắn trong ứng dụng sẽ bị xoá và không thể hoàn tác.`}
        </Text>
        <If when={error() !== null}>
          <Text testID="delete-conv-error" class="text-xs text-danger">{error() ?? ""}</Text>
        </If>
        <View class="flex-row justify-end gap-2">
          <Button testID="delete-conv-cancel" variant="ghost" label="Huỷ" autoFocus onPress={handleClose} />
          <Button
            testID="delete-conv-confirm"
            variant="destructive"
            label={deleting() ? "Đang xoá…" : "Xoá hội thoại"}
            disabled={deleting()}
            onPress={() => { void confirmDelete(); }}
          />
        </View>
      </View>
    </Modal>
  );
}

export interface RecallMessageModalProps {
  open: () => boolean;
  message: () => TimelineMessage | null;
  onClose: () => void;
  onRecalled: (updated: TimelineMessage) => void;
}

/** Confirmation dialog for recalling an outbound message. */
export function RecallMessageModal(props: RecallMessageModalProps) {
  const recalling = signal(false);
  const error = signal<string | null>(null);

  const handleClose = () => {
    if (recalling()) return;
    error.set(null);
    props.onClose();
  };

  const confirmRecall = async () => {
    const msg = props.message();
    if (!msg || recalling()) return;
    recalling.set(true);
    error.set(null);
    try {
      const res = (await ConversationNetwork.recallMessage({ messageId: msg.id })) as TimelineMessage | null;
      const updated: TimelineMessage = res && typeof res.id === "number"
        ? res
        : { ...msg, status: "removed", removedAt: new Date().toISOString(), textContent: null };
      notify("Đã thu hồi tin nhắn.", "success");
      props.onRecalled(updated);
      props.onClose();
    } catch (e) {
      const f = report(e, { retry: () => { void confirmRecall(); } });
      error.set(f.message);
    } finally {
      recalling.set(false);
    }
  };

  return (
    <Modal
      testID="recall-message-modal"
      open={props.open()}
      title="Thu hồi tin nhắn"
      onClose={handleClose}
    >
      <View class="gap-3">
        <Text class="text-[13px] text-ink">
          Tin nhắn này sẽ được thu hồi với mọi người trong cuộc hội thoại.
        </Text>
        <If when={props.message() !== null}>
          <View class="rounded-[8px] border border-edge bg-inset px-3 py-2">
            <Text class="truncate text-xs text-ink-secondary">
              {props.message() ? bodyOf(props.message()!) : ""}
            </Text>
          </View>
        </If>
        <If when={error() !== null}>
          <Text testID="recall-msg-error" class="text-xs text-danger">{error() ?? ""}</Text>
        </If>
        <View class="flex-row justify-end gap-2">
          <Button testID="recall-msg-cancel" variant="ghost" label="Huỷ" autoFocus onPress={handleClose} />
          <Button
            testID="recall-msg-confirm"
            variant="destructive"
            label={recalling() ? "Đang thu hồi…" : "Thu hồi"}
            disabled={recalling()}
            onPress={() => { void confirmRecall(); }}
          />
        </View>
      </View>
    </Modal>
  );
}
