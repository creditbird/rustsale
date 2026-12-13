import { effect, Image, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { ConversationNetwork } from "../../stores/coreBridge";
import { FOCUS, Icon, IconButton, PRESS } from "../../ui";
import {
  bodyOf,
  hhmm,
  isRecalledMessage,
  type ConversationAttachment,
  type ConversationReplyTarget,
  type TimelineMessage,
} from "../../stores/format";
import {
  extractStickerInfo,
  formatBytes,
  isImageAttachment,
  isStickerAttachment,
  isStickerMessage,
  normalizeReactionEmoji,
  QUICK_REACTIONS,
  reactionIconToCode,
  safeMediaUrl,
  type AttachmentMediaPayload,
  type ZaloStickerRef,
} from "../../stores/conversationAdv";
import { mentionSegments } from "../../stores/mentions";
import { ChannelBadge } from "./ChannelBadge";

export interface MessageBubbleProps {
  row: () => TimelineMessage;
  fallbackChannel: () => string;
  isGroup: () => boolean;
  isPinned: () => boolean;
  isHighlighted: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  mediaFailedIds: () => Set<number>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  onRetryAttachmentMedia: (att: ConversationAttachment) => void;
  onOpenGallery: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
  onOpenAttachmentFile: (att: ConversationAttachment) => void;
  onSaveAttachment: (att: ConversationAttachment) => void;
  onReply: (m: TimelineMessage) => void;
  onToggleReaction: (m: TimelineMessage, reactionCode: string, active: boolean) => void;
  onTogglePin: (m: TimelineMessage) => void;
  onForward: (m: TimelineMessage) => void;
  onRecall: (m: TimelineMessage) => void;
  onCopy: (m: TimelineMessage) => void;
}

function InlineImageAttachment(props: {
  messageId: () => number;
  att: () => ConversationAttachment;
  out: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  mediaFailedIds: () => Set<number>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  onRetry: (att: ConversationAttachment) => void;
  onOpen: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
}) {
  const imgDecodeError = signal(false);

  effect(() => {
    const a = props.att();
    if (a.id > 0 && !props.resolvedMedia()[a.id] && !props.mediaFailedIds().has(a.id)) {
      props.ensureAttachmentMedia(a);
    }
  });

  const cached = () => props.resolvedMedia()[props.att().id] ?? null;
  const fallbackUrl = () => safeMediaUrl(props.att().thumbnailUrl) ?? safeMediaUrl(props.att().remoteUrl);
  const src = () => cached()?.dataUrl ?? fallbackUrl();
  const failed = () => imgDecodeError() || (!src() && props.mediaFailedIds().has(props.att().id));
  const loading = () => !src() && !failed();

  return (
    <View class="mt-1">
      <If when={src() !== null && !imgDecodeError()}>
        <Base
          testID={`msg-img-${props.att().id}`}
          accessibilityLabel={props.att().fileName || "Xem ảnh lớn"}
          onPress={() => {
            const url = src();
            if (url) props.onOpen(props.messageId(), props.att(), url, cached()?.localPath ?? props.att().localPath ?? null);
          }}
          class={`overflow-hidden rounded-[12px] cursor-pointer disabled:cursor-default ${FOCUS}`}
        >
          <Image
            src={src() ?? ""}
            style={{ width: 220, height: 165, objectFit: "cover" }}
            class="rounded-[12px] cursor-pointer"
            onError={() => imgDecodeError.set(true)}
          />
        </Base>
      </If>

      <If when={loading()}>
        <View
          testID={`msg-img-loading-${props.att().id}`}
          class={`h-[120px] w-[200px] items-center justify-center gap-1.5 rounded-[12px] ${props.out() ? "bg-bubble-user-ink/10" : "bg-inset"}`}
        >
          <Icon name="image" size={18} class={props.out() ? "tint-bubble-user-ink/70" : "tint-ink-tertiary"} />
          <Text class={`text-xs ${props.out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}>Đang tải ảnh…</Text>
        </View>
      </If>

      <If when={failed()}>
        <View
          testID={`msg-img-error-${props.att().id}`}
          class={`flex-row items-center gap-2 rounded-[10px] border px-2.5 py-2 ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10" : "border-edge bg-inset"}`}
        >
          <Icon name="image" size={16} class={props.out() ? "tint-bubble-user-ink/70" : "tint-ink-secondary"} />
          <View class="min-w-0 flex-1">
            <Text class={`truncate text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink"}`}>
              {props.att().fileName || "[Ảnh]"}
            </Text>
            <Text class={`text-[11px] ${props.out() ? "text-bubble-user-ink/70" : "text-ink-secondary"}`}>
              Không tải được ảnh
            </Text>
          </View>
          <Base
            testID={`msg-img-retry-${props.att().id}`}
            accessibilityLabel="Thử tải lại ảnh"
            onPress={() => {
              imgDecodeError.set(false);
              props.onRetry(props.att());
            }}
            class={`rounded-[6px] px-2 py-1 cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS}`}
          >
            <Text class={`text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-accent-text"}`}>Thử lại</Text>
          </Base>
        </View>
      </If>
    </View>
  );
}

function StickerContent(props: {
  message: () => TimelineMessage;
  out: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
}) {
  const fetchedUrl = signal<string | null>(null);
  const decodeError = signal(false);
  let requested = false;

  const info = () => extractStickerInfo(props.message());

  effect(() => {
    const cur = info();
    if (cur.url || fetchedUrl() || requested) return;
    if (cur.attachmentId && cur.attachmentId > 0 && !props.resolvedMedia()[cur.attachmentId]) {
      const att = (props.message().attachments ?? []).find((a) => a.id === cur.attachmentId);
      if (att) props.ensureAttachmentMedia(att);
    }
    const convId = props.message().conversationId;
    if (cur.stickerId && convId) {
      requested = true;
      void (ConversationNetwork.stickerDetail(convId, cur.stickerId) as Promise<ZaloStickerRef | null>)
        .then((res) => {
          const safe = safeMediaUrl(res?.url);
          if (safe) fetchedUrl.set(safe);
        })
        .catch(() => {});
    }
  });

  const resolvedSrc = () => {
    const cur = info();
    if (cur.attachmentId && props.resolvedMedia()[cur.attachmentId]?.dataUrl) {
      return props.resolvedMedia()[cur.attachmentId].dataUrl;
    }
    return cur.url ?? fetchedUrl();
  };

  return (
    <View class="mt-0.5">
      <If when={resolvedSrc() !== null && !decodeError()}>
        <Image
          testID={`msg-sticker-${props.message().id}`}
          src={resolvedSrc() ?? ""}
          style={{ width: 112, height: 112, objectFit: "contain" }}
          class="rounded-[8px]"
          onError={() => decodeError.set(true)}
        />
      </If>
      <If when={resolvedSrc() === null || decodeError()}>
        <View
          testID={`msg-sticker-fallback-${props.message().id}`}
          class={`self-start rounded-[8px] px-2.5 py-1 ${props.out() ? "bg-bubble-user-ink/15" : "bg-inset"}`}
        >
          <Text class={`text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink-secondary"}`}>[Sticker]</Text>
        </View>
      </If>
    </View>
  );
}

function FileAttachmentCard(props: {
  att: () => ConversationAttachment;
  out: () => boolean;
  onOpen: (att: ConversationAttachment) => void;
  onSave: (att: ConversationAttachment) => void;
}) {
  return (
    <View
      testID={`msg-file-${props.att().id}`}
      class={`mt-1 flex-row items-center gap-2 rounded-[10px] border px-2.5 py-2 ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10" : "border-edge bg-inset"}`}
    >
      <Icon name="file-text" size={16} class={props.out() ? "tint-bubble-user-ink" : "tint-ink-secondary"} />
      <View class="min-w-0 flex-1">
        <Text class={`truncate text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink"}`}>
          {props.att().fileName || "Tệp đính kèm"}
        </Text>
        <If when={typeof props.att().sizeBytes === "number" && (props.att().sizeBytes ?? 0) > 0}>
          <Text class={`text-[11px] tabular-nums ${props.out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}>
            {formatBytes(props.att().sizeBytes ?? 0)}
          </Text>
        </If>
      </View>
      <View class="shrink-0 flex-row items-center gap-0.5">
        <IconButton
          testID={`msg-file-open-${props.att().id}`}
          icon="folder-open"
          label="Mở tệp"
          tooltip="Mở tệp"
          iconSize={14}
          class="h-7 w-7 rounded-[6px]"
          iconClass={props.out() ? "tint-bubble-user-ink" : "tint-ink-secondary"}
          onPress={() => props.onOpen(props.att())}
        />
        <IconButton
          testID={`msg-file-save-${props.att().id}`}
          icon="download"
          label="Lưu tệp về máy"
          tooltip="Lưu tệp về máy"
          iconSize={14}
          class="h-7 w-7 rounded-[6px]"
          iconClass={props.out() ? "tint-bubble-user-ink" : "tint-ink-secondary"}
          onPress={() => props.onSave(props.att())}
        />
      </View>
    </View>
  );
}

function replySnippet(target: ConversationReplyTarget): string {
  const txt = target.textContent?.trim();
  if (txt) return txt;
  const ct = (target.mediaType || target.contentType || "").toLowerCase();
  if (ct.includes("image") || ct.includes("photo")) return "[Ảnh]";
  if (ct.includes("sticker")) return "[Sticker]";
  if (ct.includes("video")) return "[Video]";
  if (ct.includes("file")) return "[Tệp]";
  return "[Tin nhắn]";
}

/**
 * A single timeline message bubble with channel badge, reply quote, inline image/sticker/file rendering,
 * recalled state, reaction summary pills, inline reaction picker and Lucide IconButton actions.
 */
export function MessageBubble(props: MessageBubbleProps) {
  const reactOpen = signal(false);

  const r = props.row;
  const out = () => r().direction === "outbound";
  const recalled = () => isRecalledMessage(r());
  const replyObj = (): ConversationReplyTarget | null => r().replyTarget ?? r().replyTo ?? null;
  const sticker = () => !recalled() && isStickerMessage(r());
  const imageAtts = () =>
    recalled() || sticker() ? [] : (r().attachments ?? []).filter((a) => isImageAttachment(a));
  const fileAtts = () =>
    recalled() || sticker()
      ? []
      : (r().attachments ?? []).filter((a) => !isImageAttachment(a) && !isStickerAttachment(a));
  const hasRenderedMedia = () => sticker() || imageAtts().length > 0 || fileAtts().length > 0;
  const trimmedText = () => r().textContent?.trim() ?? "";
  // Text split around the `@mention` ranges (plain parts word by word so the line still wraps); null when none apply.
  const mentionParts = (): { key: string; text: string; mention: boolean }[] | null => {
    const text = r().textContent ?? "";
    if (!r().mentions || r().mentions?.length === 0 || trimmedText() === "") return null;
    const segs = mentionSegments(text, r().mentions);
    if (!segs.some((x) => x.mention)) return null;
    const out: { key: string; text: string; mention: boolean }[] = [];
    for (const seg of segs) {
      const pieces = seg.mention ? [seg.text] : seg.text.match(/\S+\s*|\s+/g) ?? [];
      for (const piece of pieces) out.push({ key: String(out.length), text: piece, mention: seg.mention });
    }
    return out;
  };
  const channel = () => r().channel || props.fallbackChannel();
  const reactions = () => r().reactions ?? [];

  return (
    <View class={`px-4 py-1 ${out() ? "items-end" : "items-start"}`}>
      {/* Sender name for group chats or inbound messages */}
      <If when={!out() && props.isGroup() && (r().senderDisplayName ?? "").trim() !== ""}>
        <Text class="mb-0.5 px-1 text-[11px] font-medium text-ink-secondary">
          {r().senderDisplayName ?? ""}
        </Text>
      </If>

      <View
        testID={`msg-bubble-${r().id}`}
        class={`max-w-[74%] rounded-(--radius-bubble) px-3 py-2 ${out() ? "bg-bubble-user" : "bg-card"} ${props.isHighlighted() ? "border-2 border-focus" : ""}`}
      >
        {/* Reply quote block */}
        <If when={!recalled() && replyObj() !== null}>
          <View
            testID={`msg-reply-quote-${r().id}`}
            class={`mb-1.5 rounded-[8px] border-l-2 px-2.5 py-1 ${out() ? "border-bubble-user-ink/60 bg-bubble-user-ink/10" : "border-accent bg-inset"}`}
          >
            <Text class={`truncate text-[11px] font-semibold ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
              {replyObj()?.senderDisplayName || "Trả lời tin nhắn"}
            </Text>
            <Text class={`truncate text-xs ${out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}>
              {replyObj() ? replySnippet(replyObj()!) : ""}
            </Text>
          </View>
        </If>

        {/* Recalled notice */}
        <If when={recalled()}>
          <Text
            testID={`msg-recalled-${r().id}`}
            class={`text-[13px] italic ${out() ? "text-bubble-user-ink/70" : "text-ink-secondary"}`}
          >
            Tin nhắn đã được thu hồi
          </Text>
        </If>

        {/* Sticker */}
        <If when={sticker()}>
          <StickerContent
            message={r}
            out={out}
            resolvedMedia={props.resolvedMedia}
            ensureAttachmentMedia={props.ensureAttachmentMedia}
          />
        </If>

        {/* Inline images */}
        <If when={imageAtts().length > 0}>
          <View class="gap-1.5">
            <Each of={imageAtts()} key={(a) => String(a.id)}>
              {(att) => (
                <InlineImageAttachment
                  messageId={() => r().id}
                  att={att}
                  out={out}
                  resolvedMedia={props.resolvedMedia}
                  mediaFailedIds={props.mediaFailedIds}
                  ensureAttachmentMedia={props.ensureAttachmentMedia}
                  onRetry={props.onRetryAttachmentMedia}
                  onOpen={props.onOpenGallery}
                />
              )}
            </Each>
          </View>
        </If>

        {/* File cards */}
        <If when={fileAtts().length > 0}>
          <View class="gap-1.5">
            <Each of={fileAtts()} key={(a) => String(a.id)}>
              {(att) => (
                <FileAttachmentCard
                  att={att}
                  out={out}
                  onOpen={props.onOpenAttachmentFile}
                  onSave={props.onSaveAttachment}
                />
              )}
            </Each>
          </View>
        </If>

        {/* Text body (or fallback label when no media was rendered) */}
        <If when={!recalled() && (trimmedText() !== "" || !hasRenderedMedia())}>
          <If when={mentionParts() === null}>
            <Text class={`${hasRenderedMedia() ? "mt-1.5" : ""} text-[13px] leading-[1.45] ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
              {trimmedText() !== "" ? (r().textContent ?? "") : bodyOf(r())}
            </Text>
          </If>
          {/* A group message with @mentions: the mentioned names are highlighted. */}
          <If when={mentionParts() !== null}>
            <View testID={`msg-mentions-${r().id}`} class={`${hasRenderedMedia() ? "mt-1.5" : ""} flex-row flex-wrap`}>
              <Each of={mentionParts() ?? []} key={(p) => p.key}>
                {(p) => (
                  <Text
                    testID={p().mention ? `msg-mention-${r().id}` : undefined}
                    class={
                      p().mention
                        ? `text-[13px] leading-[1.45] font-semibold ${out() ? "text-bubble-user-ink underline" : "text-accent"}`
                        : `text-[13px] leading-[1.45] ${out() ? "text-bubble-user-ink" : "text-ink"}`
                    }
                  >
                    {p().text}
                  </Text>
                )}
              </Each>
            </View>
          </If>
        </If>

        {/* Flag only messages whose stored text had invalid UTF-8 bytes */}
        <If when={!recalled() && r().errorMessage === "invalid_utf8"}>
          <Text
            testID={`msg-invalid-utf8-${r().id}`}
            class={`mt-1 text-[11px] italic ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}
          >
            Tin nhắn có ký tự lỗi mã hóa
          </Text>
        </If>

        {/* Footer: channel badge, pinned indicator, time */}
        <View class="mt-1 flex-row items-center justify-end gap-1.5">
          <If when={channel() !== ""}>
            <ChannelBadge
              channel={channel()}
              size="xs"
              onDarkBubble={out()}
              testID={`msg-channel-badge-${r().id}`}
            />
          </If>
          <If when={props.isPinned()}>
            <Text
              testID={`msg-pinned-tag-${r().id}`}
              class={`text-[11px] font-medium ${out() ? "text-bubble-user-ink" : "text-ink"}`}
            >
              Đã ghim
            </Text>
          </If>
          <Text class={`text-[11px] tabular-nums ${out() ? "text-bubble-user-ink/70" : "text-ink-secondary"}`}>
            {hhmm(r().occurredAt)}
          </Text>
        </View>
      </View>

      {/* Reaction summary pills */}
      <If when={!recalled() && reactions().length > 0}>
        <View
          testID={`msg-reactions-${r().id}`}
          class={`mt-1 flex-row flex-wrap items-center gap-1 ${out() ? "justify-end" : "justify-start"}`}
        >
          <Each of={reactions()} key={(g, idx) => `${g.reactionIcon}-${idx}`}>
            {(g, idx) => (
              <Base
                testID={`msg-reaction-${r().id}-${idx()}`}
                accessibilityLabel={`Cảm xúc ${normalizeReactionEmoji(g().reactionIcon)} (${g().count})`}
                onPress={() => props.onToggleReaction(r(), reactionIconToCode(g().reactionIcon), !g().includesMe)}
                class={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 cursor-pointer disabled:cursor-default ${FOCUS} ${g().includesMe ? "border-accent bg-accent/15" : "border-edge bg-card hover:bg-ink/6"}`}
              >
                <Text class="text-xs">{normalizeReactionEmoji(g().reactionIcon)}</Text>
                <Text class={`text-[11px] font-medium tabular-nums ${g().includesMe ? "text-accent-text" : "text-ink-secondary"}`}>
                  {String(g().count)}
                </Text>
              </Base>
            )}
          </Each>
        </View>
      </If>

      {/* Inline quick reaction picker */}
      <If when={reactOpen() && !recalled()}>
        <View
          testID={`msg-reaction-picker-${r().id}`}
          class="mt-1 flex-row items-center gap-0.5 rounded-full border border-edge bg-menu px-1.5 py-0.5 shadow-md"
        >
          <Each of={QUICK_REACTIONS} key={(opt) => opt.code}>
            {(opt) => (
              <Base
                testID={`msg-react-opt-${r().id}-${opt().code}`}
                accessibilityLabel={opt().label}
                onPress={() => {
                  const existing = reactions().find(
                    (g) => reactionIconToCode(g.reactionIcon) === opt().code && g.includesMe,
                  );
                  reactOpen.set(false);
                  props.onToggleReaction(r(), opt().code, !existing);
                }}
                class={`h-7 w-7 items-center justify-center rounded-full cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS}`}
              >
                <Text class="text-[14px]">{opt().emoji}</Text>
              </Base>
            )}
          </Each>
        </View>
      </If>

      {/* Compact Lucide IconButton actions row */}
      <If when={!recalled()}>
        <View class={`mt-0.5 flex-row items-center gap-0.5 ${out() ? "justify-end" : "justify-start"}`}>
          <IconButton
            testID={`msg-reply-${r().id}`}
            icon="reply"
            label="Trả lời"
            tooltip="Trả lời"
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            onPress={() => props.onReply(r())}
          />
          <IconButton
            testID={`msg-react-${r().id}`}
            icon="smile-plus"
            label="Thả cảm xúc"
            tooltip="Thả cảm xúc"
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            onPress={() => reactOpen.set(!reactOpen())}
          />
          <IconButton
            testID={`msg-pin-${r().id}`}
            icon="pin"
            label={props.isPinned() ? "Bỏ ghim tin nhắn" : "Ghim tin nhắn"}
            tooltip={props.isPinned() ? "Bỏ ghim tin nhắn" : "Ghim tin nhắn"}
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            iconClass={props.isPinned() ? "tint-accent-text" : "tint-ink-secondary"}
            onPress={() => props.onTogglePin(r())}
          />
          <IconButton
            testID={`msg-forward-${r().id}`}
            icon="forward"
            label="Chuyển tiếp"
            tooltip="Chuyển tiếp"
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            onPress={() => props.onForward(r())}
          />
          <If when={out()}>
            <IconButton
              testID={`msg-recall-${r().id}`}
              icon="rotate-ccw"
              label="Thu hồi tin nhắn"
              tooltip="Thu hồi tin nhắn"
              iconSize={13}
              class="h-6 w-6 rounded-[6px]"
              onPress={() => props.onRecall(r())}
            />
          </If>
          <IconButton
            testID={`msg-copy-${r().id}`}
            icon="copy"
            label="Sao chép nội dung"
            tooltip="Sao chép nội dung"
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            onPress={() => props.onCopy(r())}
          />
        </View>
      </If>
    </View>
  );
}
