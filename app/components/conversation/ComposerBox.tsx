import { Image, signal, Text, View, type JSX } from "nsh";
import { Button as Base, Input as BaseInput } from "nsh/base";
import { FOCUS, Icon, IconButton, Tooltip } from "../../ui";
import { bodyOf, type TimelineMessage } from "../../stores/format";
import { activeMentionQuery, suggestMembers } from "../../stores/mentions";
import {
  channelDisplayLabel,
  type GroupMemberDetail,
  formatBytes,
  isImageAttachment,
  type ComposerAttachmentItem,
  type InboxReplyTarget,
} from "../../stores/conversationAdv";

export interface ComposerBoxProps {
  draft: () => string;
  sending: () => boolean;
  pickingFiles: () => boolean;
  replyingTo: () => TimelineMessage | null;
  attachments: () => ComposerAttachmentItem[];
  replyTargets: () => InboxReplyTarget[];
  selectedTargetId: () => number | null;
  emojiOpen: () => boolean;
  templatesOpen: () => boolean;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onCancelReply: () => void;
  onPickAttachments: () => void;
  onPasteImage: () => void;
  onRemoveAttachment: (item: ComposerAttachmentItem) => void;
  onToggleEmoji: () => void;
  onToggleTemplates: () => void;
  onSelectTarget: (conversationId: number) => void;
  /** Group members that can be `@mentioned`; omit (or return `[]`) outside groups. */
  mentionMembers?: () => GroupMemberDetail[];
  onPickMention?: (member: GroupMemberDetail) => void;
  /** `@All` is offered (Zalo groups only). */
  mentionAll?: () => boolean;
  /** Optional anchored `<Popover>` wrapping the emoji toolbar trigger (`composer-emoji-btn`). */
  emojiControl?: JSX.Element;
  /** Optional anchored `<Popover>` wrapping the quick-templates toolbar trigger (`composer-templates-btn`). */
  templatesControl?: JSX.Element;
}

/**
 * OpenMausBot 22px floating composer shell (no blue focus ring, no manual file path input).
 * 3-layer layout:
 *   1. Optional ReplyBar + AttachmentPreviewQueue (real thumbnails via readStagedImageDataUrl)
 *   2. Borderless multiline Input (Enter sends via submitBehavior="submit", Shift+Enter newline, / templates)
 *   3. Bottom toolbar: paperclip, image (clipboard), smile (emoji/sticker), zap (templates) | target channel + round send
 */
export function ComposerBox(props: ComposerBoxProps) {
  const inputHeight = signal(36);

  const mentionOptions = (): GroupMemberDetail[] => {
    const members = props.mentionMembers?.() ?? [];
    const allowAll = props.mentionAll?.() ?? false;
    if (members.length === 0 && !allowAll) return [];
    const token = activeMentionQuery(props.draft());
    return token === null ? [] : suggestMembers(members, token.query, 6, allowAll);
  };

  const isEmpty = () =>
    props.draft().trim() === "" &&
    props.attachments().filter((a) => a.status === "ready" && a.stagedAttachmentId !== null).length === 0;

  return (
    <View class="px-4 pb-3 pt-1.5">
      <View
        testID="composer-shell"
        class="rounded-[22px] border border-edge bg-composer px-3.5 pt-2.5 pb-2 hover:border-hairline focus-within:border-hairline"
      >
        {/* Layer 1a: ReplyBar */}
        <If when={props.replyingTo() !== null}>
          <View
            testID="composer-reply-bar"
            class="mb-2 flex-row items-center justify-between gap-2 rounded-[10px] border-l-2 border-accent bg-inset px-2.5 py-1.5"
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="truncate text-[11px] font-semibold text-ink">
                {`Đang trả lời ${props.replyingTo()?.senderDisplayName || (props.replyingTo()?.direction === "outbound" ? "chính bạn" : "khách hàng")}`}
              </Text>
              <Text testID="composer-reply-preview" class="truncate text-xs text-ink-secondary">
                {props.replyingTo() ? bodyOf(props.replyingTo()!) : ""}
              </Text>
            </View>
            <IconButton
              testID="composer-reply-cancel"
              icon="x"
              label="Huỷ trả lời"
              tooltip="Huỷ trả lời"
              iconSize={14}
              onPress={props.onCancelReply}
            />
          </View>
        </If>

        {/* Layer 1b: Staged AttachmentPreviewQueue */}
        <If when={props.attachments().length > 0}>
          <View testID="attachment-preview-queue" class="mb-2 flex-row flex-wrap gap-2">
            <Each of={props.attachments()} key={(it) => it.localId}>
              {(item) => {
                const isImg = () => isImageAttachment({ mediaType: item().mediaType, mimeType: item().mimeType });
                return (
                  <View
                    testID={`attachment-item-${item().localId}`}
                    class={`flex-row items-center gap-2 rounded-[10px] border px-2 py-1.5 ${item().status === "error" ? "border-danger/40 bg-danger/10" : "border-edge bg-inset"}`}
                  >
                    <If when={Boolean(item().thumbnailDataUrl)}>
                      <Image
                        testID={`attachment-thumb-${item().localId}`}
                        src={item().thumbnailDataUrl ?? ""}
                        style={{ width: 40, height: 40, objectFit: "cover" }}
                        class="rounded-[8px]"
                      />
                    </If>
                    <If when={!item().thumbnailDataUrl}>
                      <View class="h-10 w-10 items-center justify-center rounded-[8px] bg-card">
                        <Icon name={isImg() ? "image" : "file-text"} size={16} class="tint-ink-secondary" />
                      </View>
                    </If>
                    <View class="max-w-[160px]">
                      <Text class="truncate text-xs font-medium text-ink">{item().fileName}</Text>
                      <Text class="text-[11px] text-ink-tertiary tabular-nums">
                        {item().status === "staging"
                          ? "Đang nạp…"
                          : item().status === "removing"
                            ? "Đang xoá…"
                            : item().status === "error"
                              ? "Lỗi"
                              : formatBytes(item().sizeBytes)}
                      </Text>
                    </View>
                    <IconButton
                      testID={`remove-attachment-${item().localId}`}
                      icon="x"
                      label={`Gỡ ${item().fileName}`}
                      tooltip="Gỡ tệp"
                      iconSize={13}
                      disabled={item().status === "removing"}
                      class="h-6 w-6 rounded-full"
                      onPress={() => props.onRemoveAttachment(item())}
                    />
                  </View>
                );
              }}
            </Each>
          </View>
        </If>

        {/* Layer 1b: @mention suggestions (groups only) */}
        <If when={mentionOptions().length > 0}>
          <View testID="composer-mention-list" class="mb-1.5 gap-0.5 rounded-[10px] border border-edge bg-inset p-1">
            <Each of={mentionOptions()} key={(m) => (m.identity_id === null ? "all" : String(m.identity_id))}>
              {(m) => (
                <Base
                  testID={`composer-mention-${m().identity_id === null ? "all" : m().identity_id}`}
                  accessibilityLabel={`Nhắc ${m().display_name}`}
                  onPress={() => props.onPickMention?.(m())}
                  class="flex-row items-center rounded-[8px] px-2.5 py-1.5 cursor-pointer hover:bg-ink/6"
                >
                  <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{`@${m().display_name}`}</Text>
                </Base>
              )}
            </Each>
          </View>
        </If>

        {/* Layer 2: Borderless multiline input (Enter sends, Shift+Enter newline) */}
        <BaseInput
          testID="composer"
          value={props.draft()}
          multiline
          submitBehavior="submit"
          returnKeyType="send"
          placeholder="Nhập tin nhắn… (gõ / để chọn mẫu nhanh)"
          onChange={({ value }) => props.onDraftChange(value)}
          onSubmit={() => props.onSend()}
          onPaste={(e) => {
            if ((e.files?.length ?? 0) > 0) props.onPasteImage();
          }}
          onContentSizeChange={({ size }) => {
            const next = Math.min(136, Math.max(36, Math.ceil(size.height) + 8));
            if (next !== inputHeight()) inputHeight.set(next);
          }}
          style={{ height: inputHeight() }}
          class="border-0 bg-transparent px-0.5 py-1 text-[14px] leading-[1.45] text-ink placeholder:text-ink-tertiary"
        />

        {/* Layer 3: Bottom toolbar */}
        <View class="flex-row items-center justify-between gap-2 pt-1.5">
          {/* Left: OS file picker, clipboard paste image, emoji/sticker, quick templates */}
          <View class="flex-row items-center gap-1">
            <IconButton
              testID="composer-attach-btn"
              icon="paperclip"
              label="Đính kèm tệp"
              tooltip="Đính kèm tệp"
              disabled={props.pickingFiles()}
              class="h-7 w-7 rounded-full"
              onPress={props.onPickAttachments}
            />
            <IconButton
              testID="composer-paste-image-btn"
              icon="image"
              label="Dán ảnh từ clipboard"
              tooltip="Dán ảnh từ clipboard"
              disabled={props.pickingFiles()}
              class="h-7 w-7 rounded-full"
              onPress={props.onPasteImage}
            />
            {props.emojiControl ?? (
              <IconButton
                testID="composer-emoji-btn"
                icon="smile"
                label="Biểu tượng & Sticker Zalo"
                tooltip="Biểu tượng & Sticker Zalo"
                class={`h-7 w-7 rounded-full ${props.emojiOpen() ? "bg-ink/10" : ""}`}
                iconClass={props.emojiOpen() ? "tint-ink" : "tint-ink-secondary"}
                onPress={props.onToggleEmoji}
              />
            )}
            {props.templatesControl ?? (
              <IconButton
                testID="composer-templates-btn"
                icon="zap"
                label="Mẫu trả lời nhanh"
                tooltip="Mẫu trả lời nhanh"
                class={`h-7 w-7 rounded-full ${props.templatesOpen() ? "bg-ink/10" : ""}`}
                iconClass={props.templatesOpen() ? "tint-ink" : "tint-ink-secondary"}
                onPress={props.onToggleTemplates}
              />
            )}
          </View>

          {/* Right: Multi-channel target selector + Round send button */}
          <View class="flex-row items-center gap-2">
            <If when={props.replyTargets().length > 1}>
              <View testID="composer-channel-selector" class="flex-row items-center gap-1">
                <Each of={props.replyTargets()} key={(t) => String(t.conversationId)}>
                  {(t) => {
                    const active = () => props.selectedTargetId() === t().conversationId;
                    return (
                      <Base
                        testID={`composer-target-${t().conversationId}`}
                        accessibilityLabel={`Gửi qua ${channelDisplayLabel(t().channel)}`}
                        selected={active()}
                        onPress={() => props.onSelectTarget(t().conversationId)}
                        class={`rounded-full border px-2 py-0.5 cursor-pointer disabled:cursor-default ${FOCUS} ${active() ? "border-ink bg-ink" : "border-edge bg-transparent hover:bg-ink/6"}`}
                      >
                        <Text class={`text-[11px] font-medium ${active() ? "text-app" : "text-ink-secondary"}`}>
                          {channelDisplayLabel(t().channel)}
                        </Text>
                      </Base>
                    );
                  }}
                </Each>
              </View>
            </If>

            <Base
              testID="send"
              disabled={props.sending()}
              accessibilityLabel="Gửi tin nhắn"
              tooltip={<Tooltip text="Gửi tin nhắn (Enter)" placement="top" delay={250} />}
              onPress={props.onSend}
              class={`h-8 w-8 rounded-full bg-ink items-center justify-center cursor-pointer hover:bg-ink/90 active:bg-ink/80 disabled:opacity-35 disabled:cursor-default ${FOCUS} ${isEmpty() ? "opacity-45" : ""}`}
            >
              <Icon name="arrow-up" size={16} class="tint-app" />
            </Base>
          </View>
        </View>
      </View>
    </View>
  );
}
