import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { ConversationActions, ConversationNetwork } from "../../stores/coreBridge";
import { forwardMessageTo, type ForwardResult } from "../../stores/forwardMessage";
import { Badge, Button, Checkbox, Input, Modal, ROW } from "../../ui";
import { bodyOf, type TimelineMessage } from "../../stores/format";
import {
  filterForwardTargets,
  type InboxItem,
} from "../../stores/conversationAdv";
import { notify, report } from "../../stores/toast";
import { ChannelBadge } from "./ChannelBadge";

export interface ForwardConversationDialogProps {
  open: () => boolean;
  message: () => TimelineMessage | null;
  inboxItems: () => InboxItem[];
  onClose: () => void;
  onForwarded?: () => void;
}

/**
 * Multi-target forward dialog: select 1 or more conversations. Text goes through ConversationNetwork.forwardMessage;
 * an image or file is staged from the original attachment and sent with ConversationActions.sendBatch (RS #525).
 */
export function ForwardConversationDialog(props: ForwardConversationDialogProps) {
  const query = signal("");
  const selectedIds = signal<number[]>([]);
  const submitting = signal(false);
  const error = signal<string | null>(null);
  const lastResult = signal<ForwardResult | null>(null);

  effect(() => {
    if (props.open()) {
      void props.message()?.id;
      query.set("");
      selectedIds.set([]);
      error.set(null);
      lastResult.set(null);
    }
  });

  const targets = () =>
    filterForwardTargets(props.inboxItems(), props.message()?.conversationId ?? null, query());

  const toggleTarget = (conversationId: number) => {
    if (submitting()) return;
    const prev = selectedIds();
    if (prev.includes(conversationId)) {
      selectedIds.set(prev.filter((id) => id !== conversationId));
    } else if (prev.length < 10) {
      selectedIds.set([...prev, conversationId]);
    }
  };

  const handleClose = () => {
    if (submitting()) return;
    props.onClose();
  };

  const submitForward = async () => {
    const msg = props.message();
    const ids = selectedIds();
    if (!msg || ids.length === 0 || submitting()) return;
    submitting.set(true);
    error.set(null);
    try {
      const opId = `fwd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await forwardMessageTo(msg, ids, opId, {
        forwardText: (args) => ConversationNetwork.forwardMessage(args),
        stageFromAttachment: (conversationId, attachmentId) =>
          ConversationNetwork.stageFromAttachment(conversationId, attachmentId),
        sendBatch: (args) => ConversationActions.sendBatch(args),
      });
      if (res && Array.isArray(res.targets)) {
        lastResult.set(res);
        const failed = res.targets.filter((t) => t.status === "failed").length;
        if (failed === 0) {
          notify(`Đã chuyển tiếp tin nhắn tới ${ids.length} hội thoại.`, "success");
          props.onForwarded?.();
          props.onClose();
        } else {
          notify(`Chuyển tiếp hoàn tất với ${failed} hội thoại lỗi.`, "warning");
          props.onForwarded?.();
        }
      } else {
        notify(`Đã chuyển tiếp tin nhắn tới ${ids.length} hội thoại.`, "success");
        props.onForwarded?.();
        props.onClose();
      }
    } catch (e) {
      const f = report(e, { retry: () => { void submitForward(); } });
      error.set(f.message);
    } finally {
      submitting.set(false);
    }
  };

  return (
    <Modal
      testID="forward-dialog"
      open={props.open()}
      title="Chuyển tiếp tin nhắn"
      onClose={handleClose}
      class="m-auto w-[460px] max-w-[92%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        <If when={props.message() !== null}>
          <View class="rounded-[10px] border border-edge bg-inset px-3 py-2">
            <Text class="text-[11px] font-medium text-ink-secondary">Nội dung chuyển tiếp</Text>
            <Text testID="forward-source-preview" class="truncate text-xs text-ink">
              {props.message() ? bodyOf(props.message()!) : ""}
            </Text>
          </View>
        </If>

        <Input
          testID="forward-search-input"
          variant="search"
          value={query()}
          onValue={(v) => query.set(v)}
          placeholder="Tìm hội thoại đích…"
          autoFocus
        />

        <If when={targets().length === 0}>
          <Text testID="forward-empty" class="py-4 text-center text-xs text-ink-secondary">
            Không có hội thoại đích phù hợp.
          </Text>
        </If>

        <If when={targets().length > 0}>
          <Scroll class="max-h-[240px] rounded-[8px] bg-inset p-1">
            <View class="gap-1">
              <Each of={targets()} key={(t) => String(t.conversationId)}>
                {(t) => {
                  const chosen = () => selectedIds().includes(t().conversationId);
                  return (
                    <Base
                      testID={`forward-target-${t().conversationId}`}
                      accessibilityLabel={t().title}
                      selected={chosen()}
                      onPress={() => toggleTarget(t().conversationId)}
                      class={`flex-row items-center justify-between gap-2 rounded-[6px] px-2.5 py-2 ${ROW}`}
                    >
                      <View class="min-w-0 flex-1 flex-row items-center gap-2">
                        <Checkbox
                          checked={chosen()}
                          onChange={() => toggleTarget(t().conversationId)}
                          label={t().title}
                        />
                      </View>
                      <ChannelBadge channel={t().channel} size="xs" />
                    </Base>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </If>

        <If when={lastResult() !== null}>
          <View testID="forward-result-summary" class="gap-1 rounded-[8px] border border-edge bg-inset p-2.5">
            <Each of={lastResult()?.targets ?? []} key={(t) => String(t.targetConversationId)}>
              {(tr) => (
                <View class="gap-0.5">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs text-ink">{`Hội thoại #${tr().targetConversationId}`}</Text>
                    <Badge
                      label={tr().status}
                      tone={tr().status === "failed" ? "danger" : "success"}
                    />
                  </View>
                  <If when={tr().status === "failed" && !!tr().errorMessage}>
                    <Text testID={`forward-target-error-${tr().targetConversationId}`} class="text-[11px] text-danger">
                      {tr().errorMessage ?? ""}
                    </Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </If>

        <If when={error() !== null}>
          <Text testID="forward-error" class="text-xs text-danger">{error() ?? ""}</Text>
        </If>

        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs text-ink-secondary tabular-nums">
            {`Đã chọn ${selectedIds().length} hội thoại`}
          </Text>
          <View class="flex-row items-center gap-2">
            <Button testID="forward-cancel-btn" variant="ghost" label="Huỷ" onPress={handleClose} />
            <Button
              testID="forward-submit-btn"
              variant="primary"
              icon="forward"
              label={submitting() ? "Đang gửi…" : `Chuyển tiếp${selectedIds().length > 0 ? ` (${selectedIds().length})` : ""}`}
              disabled={submitting() || selectedIds().length === 0}
              onPress={() => { void submitForward(); }}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}
