import { cleanup, effect, Image, reduceMotion, signal, Text, View, type InputRef, type JSX, type PasteEvent } from "nsh";
import { Button as Base, Input as BaseInput, Popover } from "nsh/base";
import { BLUR_BAR, BLUR_FLOAT, FOCUS, GLASS_SURFACE, Icon, IconButton, POPUP_FROM, POPUP_MOTION, Tooltip } from "../../ui";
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
import type { DropEventLike } from "../../stores/mediaSpool";

/** The largest file Ctrl+V reads (8 MiB, as `MAX_STAGE_BYTES`): a larger one reaches `onPaste` in `tooLarge`. */
export const COMPOSER_PASTE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Where a Ctrl+V goes (RS #451). Files, local file URLs or a too-large file go to `onPasteFiles`. A paste with no
 * files and no text/html at all is what Linux X11/Wayland screenshot tools (Flameshot, Spectacle) produce: the shell
 * hands no image in `files`, so the system clipboard image is read through `onPasteImage` (pure-Rul
 * `stageClipboardImage`). Plain text or HTML is left to the input and never reads the clipboard image.
 */
export function routeComposerPaste(e: PasteEvent, onPasteFiles: ((e: PasteEvent) => void) | undefined, onPasteImage: (() => void) | undefined): void {
  const fileCount = (e.files?.length ?? 0) + (e.uris?.length ?? 0) + (e.tooLarge?.length ?? 0);
  if (fileCount > 0) {
    onPasteFiles?.(e);
    return;
  }
  if ((e.text ?? "") === "" && (e.html ?? "") === "") onPasteImage?.();
}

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
  /** Ctrl+V of files, local file URLs or a file over the limit (`PasteEvent`): the screen stages them or says why not. */
  onPasteFiles?: (e: PasteEvent) => void;
  /** Files dropped on the composer (`onFileDrop`). */
  onDropFiles?: (e: DropEventLike) => void;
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
  /** RS #543 / #547: optional ref callback for focusing the composer input (clears to `null` on unmount). */
  onInputRef?: (ref: InputRef | null) => void;
}

/**
 * OpenMausBot 22px floating composer shell (no blue focus ring, no manual file path input).
 * 3-layer layout:
 *   1. Optional ReplyBar + AttachmentPreviewQueue (real thumbnails via readStagedImageDataUrl)
 *   2. Borderless multiline Input (Enter sends via submitBehavior="submit", Shift+Enter newline, / templates)
 *   3. Bottom toolbar: paperclip, image (clipboard), smile (emoji/sticker), zap (templates) | target channel + round send
 */
/** One line of the composer input in points (14px text, 21px line) and the line cap of its autogrow (RS #494). */
export const COMPOSER_LINE_PX = 21;
export const COMPOSER_MAX_LINES = 6;
const COMPOSER_INPUT_PAD = 8;

/** The input height for a measured content height: one line at least, `COMPOSER_MAX_LINES` lines at most (then it scrolls). */
export function composerInputHeight(contentHeight: number): number {
  const min = COMPOSER_LINE_PX + COMPOSER_INPUT_PAD;
  const max = COMPOSER_LINE_PX * COMPOSER_MAX_LINES + COMPOSER_INPUT_PAD;
  return Math.min(max, Math.max(min, Math.ceil(contentHeight) + COMPOSER_INPUT_PAD));
}

export function ComposerBox(props: ComposerBoxProps) {
  const inputHeight = signal(COMPOSER_LINE_PX + COMPOSER_INPUT_PAD);
  cleanup(() => props.onInputRef?.(null));

  const mentionOptions = (): GroupMemberDetail[] => {
    const members = props.mentionMembers?.() ?? [];
    const allowAll = props.mentionAll?.() ?? false;
    if (members.length === 0 && !allowAll) return [];
    const token = activeMentionQuery(props.draft());
    return token === null ? [] : suggestMembers(members, token.query, 6, allowAll);
  };

  /** RS #442: Esc / a press outside dismisses the suggestion list until the user changes the token (types on, or starts a new `@`). */
  const mentionToken = () => activeMentionQuery(props.draft());
  const dismissedAt = signal<string | null>(null);
  const tokenKey = (t: { start: number; query: string }): string => `${t.start}:${t.query}`;
  effect(() => {
    if (mentionToken() === null && dismissedAt() !== null) dismissedAt.set(null);
  });
  const mentionOpen = (): boolean => {
    const token = mentionToken();
    if (token === null || dismissedAt() === tokenKey(token)) return false;
    return mentionOptions().length > 0;
  };

  /** A file is being dragged over the composer: the border says it can be dropped. */
  const dragOver = signal(false);

  const isEmpty = () =>
    props.draft().trim() === "" &&
    props.attachments().filter((a) => a.status === "ready" && a.stagedAttachmentId !== null).length === 0;

  return (
    <View class="px-4 pb-3 pt-1.5">
      <View
        testID="composer-shell"
        style={{ backdropFilter: BLUR_BAR }}
        class={`rounded-[22px] border px-3.5 pt-2.5 pb-2 transition-colors duration-150 ease-out ${dragOver() ? "border-accent bg-inset" : "border-edge bg-composer/94 hover:border-hairline focus-within:border-hairline"}`}
        onFileDragEnter={() => dragOver.set(true)}
        onFileDragLeave={() => dragOver.set(false)}
        onFileDrop={(e) => {
          dragOver.set(false);
          props.onDropFiles?.(e);
        }}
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

        {/* Layer 1b + 2: @mention suggestions (groups only, a Popover over the input: Esc / press outside closes it) + borderless multiline input */}
        <If when={props.replyTargets().length > 1}>
          <View testID="composer-channel-selector" class="mb-1.5 flex-row items-center gap-1">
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

        {/* RS #494: ONE frame, ONE row: tools on the left, the input growing up to 6 lines, send on the right (accent with text, grey when empty) */}
        <View class="flex-row items-end gap-1.5">
          <View testID="composer-tools" class="shrink-0 flex-row items-center gap-0.5 pb-0.5">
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
          <View class="min-w-0 flex-1">
        <Popover
          open={mentionOpen()}
          placement="top"
          align="start"
          offset={6}
          margin={8}
          closeOnEscape
          closeOnPressOutside
          popupClass={`w-[280px] max-w-full gap-0.5 rounded-[10px] border border-edge ${GLASS_SURFACE} p-1 shadow-lg${reduceMotion() ? "" : ` ${POPUP_MOTION}`}`}
          popupStyle={{ backdropFilter: BLUR_FLOAT }}
          popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
          popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
          onOpenChange={(e) => {
            // The input is the trigger: pressing it must not toggle the list, only Esc / outside presses dismiss it.
            if (e.open) return;
            const token = mentionToken();
            if (token !== null) dismissedAt.set(tokenKey(token));
          }}
          trigger={
            <BaseInput
              ref={(r: InputRef) => props.onInputRef?.(r)}
              testID="composer"
              value={props.draft()}
              multiline
              submitBehavior="submit"
              returnKeyType="send"
              placeholder="Nhập tin nhắn… (gõ / để chọn mẫu nhanh)"
              onChange={({ value }) => props.onDraftChange(value)}
              onSubmit={() => props.onSend()}
              pasteBehavior="insert"
              pasteMaxSize={COMPOSER_PASTE_MAX_BYTES}
              onPaste={(e) => routeComposerPaste(e, props.onPasteFiles, props.onPasteImage)}
              onContentSizeChange={({ size }) => {
                const next = composerInputHeight(size.height);
                if (next !== inputHeight()) inputHeight.set(next);
              }}
              style={{ height: inputHeight() }}
              class="border-0 bg-transparent px-0.5 py-1 text-[14px] leading-[21px] text-ink placeholder:text-ink-tertiary"
            />
          }
        >
          <View testID="composer-mention-list" class="gap-0.5">
            <Each of={mentionOptions()} key={(m) => (m.identity_id === null ? "all" : String(m.identity_id))}>
              {(m) => (
                <Base
                  testID={`composer-mention-${m().identity_id === null ? "all" : m().identity_id}`}
                  accessibilityLabel={`Nhắc ${m().display_name}`}
                  onPress={() => props.onPickMention?.(m())}
                  class={`flex-row items-center rounded-[8px] px-2.5 py-1.5 cursor-pointer transition-colors duration-150 ease-out hover:bg-ink/6 active:bg-ink/10 ${FOCUS}`}
                >
                  <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{`@${m().display_name}`}</Text>
                </Base>
              )}
            </Each>
          </View>
        </Popover>
          </View>
          <Base
              testID="send"
              disabled={props.sending()}
              accessibilityLabel="Gửi tin nhắn"
              tooltip={<Tooltip text="Gửi tin nhắn (Enter)" placement="top" delay={250} />}
              onPress={props.onSend}
              class={`h-8 w-8 shrink-0 rounded-full items-center justify-center cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out motion-reduce:transition-none ${FOCUS} ${isEmpty() ? "bg-ink/8 hover:bg-ink/12" : "bg-accent hover:bg-accent/90 active:bg-accent/80"} disabled:opacity-35`}
            >
              <Icon name="arrow-up" size={16} class={isEmpty() ? "tint-ink-tertiary" : "tint-accent-ink"} />
            </Base>
        </View>
      </View>
    </View>
  );
}
