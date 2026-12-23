import { effect, Image, reduceMotion, signal, Text, Video, View } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { ConversationNetwork } from "../../stores/coreBridge";
import { BLUR_BAR, BLUR_FLOAT, FOCUS, GLASS_SURFACE, Icon, IconButton, POPUP_FROM, POPUP_MOTION, PRESS, PRESS_SCALE, Tooltip } from "../../ui";
import {
  bodyOf,
  hhmm,
  isRecalledMessage,
  recalledOriginalText,
  type ConversationAttachment,
  type ConversationReplyTarget,
  type TimelineMessage,
} from "../../stores/format";
import {
  collageLayoutKind,
  extractStickerInfo,
  formatBytes,
  isImageAttachment,
  isLinkShadowAttachment,
  isStickerAttachment,
  isStickerMessage,
  isTextOrLinkAttachment,
  isTgsStickerAttachment,
  isWebmStickerAttachment,
  messageImageAttachments,
  needsLocalThumbnail,
  normalizeReactionEmoji,
  outboundStatusKind,
  parseEmailMessageMeta,
  QUICK_REACTIONS,
  reactionIconToCode,
  recalledImageAttachments,
  resolveStickerUrl,
  safeMediaUrl,
  type AttachmentMediaPayload,
  type CollageImageEntry,
  type TimelineMessageWithSender,
  type ZaloStickerRef,
} from "../../stores/conversationAdv";
import { isTelegramMediaChannel, MAX_RESOLVED_MEDIA } from "../../stores/mediaSpool";
import { isWhatsappMediaAttachment, isWhatsappMediaUrl } from "../../stores/videoAttachment";
import { showRecalledOriginal as showRecalledOriginalPref } from "../../stores/uiPrefs";
import { localizeSendError } from "../../stores/channelAccountStatus";
import { formatEmoticons } from "../../stores/emoticons";
import { extractMessageMentions } from "../../stores/mentions";
import {
  canReactMessage,
  extractMessageLinkCard,
  extractZaloCallInfo,
  extractZaloEcard,
  openExternalUrl,
  shortenDisplayUrl,
  tokenizeTextWithLinksAndMentions,
  type ExtractedCallInfo,
  type ExtractedLinkCard,
  type ExtractedZaloEcard,
  type InlineMessageToken,
} from "../../stores/linkParser";
import { isVideoAttachment } from "../../stores/videoAttachment";
import { ChannelBadge } from "./ChannelBadge";
import { VideoBubble } from "./VideoBubble";
import { AvatarCircle, SenderAvatar } from "./ConversationAvatar";
import type { GroupMemberProfileTarget } from "./GroupMemberProfileModal";

// Module-level failed-media registries (recycle-safe: zero per-row signals inside `<List>`).
const failedStickerMediaUrls = signal<ReadonlySet<string>>(new Set());
const failedEcardBannerUrls = signal<ReadonlySet<string>>(new Set());

function markStickerMediaFailed(url: string): void {
  if (url === "" || failedStickerMediaUrls().has(url)) return;
  const next = new Set(failedStickerMediaUrls());
  next.add(url);
  failedStickerMediaUrls.set(next);
}

function markEcardBannerFailed(url: string): void {
  if (url === "" || failedEcardBannerUrls().has(url)) return;
  const next = new Set(failedEcardBannerUrls());
  next.add(url);
  failedEcardBannerUrls.set(next);
}

/** Tests only: forgets failed sticker/ecard URLs. */
export function resetMessageBubbleMediaErrorsForTests(): void {
  failedStickerMediaUrls.set(new Set());
  failedEcardBannerUrls.set(new Set());
}

export interface MessageBubbleProps {
  row: () => TimelineMessage;
  fallbackChannel: () => string;
  isGroup: () => boolean;
  isPinned: () => boolean;
  isHighlighted: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  mediaFailedIds: () => Set<number>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  /**
   * RS #454: the <=320px thumbnail `file://` of an image whose own `thumbnailUrl` is the original (or empty). All three
   * are optional: a caller without them keeps the old path (`thumbnailUrl`, else `remoteUrl`).
   */
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  thumbFailedIds?: () => Set<number>;
  ensureAttachmentThumb?: (attachmentId: number, localPath?: string | null) => void;
  onRetryAttachmentMedia: (att: ConversationAttachment) => void;
  onOpenGallery: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
  onOpenAttachmentFile: (att: ConversationAttachment) => void;
  /** RS #526: opens the in-app video viewer for a video attachment (all channels). Without it a video falls back to the file card. */
  onOpenVideo?: (messageId: number, att: ConversationAttachment) => void;
  onSaveAttachment: (att: ConversationAttachment) => void;
  /** RS #438: "Mở thư mục chứa tệp" of a file card (saves to exports/ without a duplicate, then opens that folder). */
  onOpenAttachmentFolder?: (att: ConversationAttachment) => void;
  onReply: (m: TimelineMessage) => void;
  onToggleReaction: (m: TimelineMessage, reactionCode: string, active: boolean) => void;
  onTogglePin: (m: TimelineMessage) => void;
  onForward: (m: TimelineMessage) => void;
  onRecall: (m: TimelineMessage) => void;
  onCopy: (m: TimelineMessage) => void;
  /** Optional grouped collage images across 1 or more coalesced image-only messages. */
  collageImages?: () => CollageImageEntry[];
  /** Optional footer timestamp override (newest message in a coalesced album). */
  displayTimestamp?: () => string;
  /** Later bubble of a same-sender 2-minute cluster: hides the repeated name/avatar and tightens the gap above. */
  isClusterContinuation?: () => boolean;
  /** Last bubble of its cluster (default true); a bubble followed by a continuation squares its bottom corner on the sender side (RS #494). */
  isClusterEnd?: () => boolean;
  /** Show the channel chip in the footer: only a conversation merged from several channels needs it (default true for a standalone bubble). */
  showChannelChip?: () => boolean;
  /** Click handler for group sender headers and inline `@mention` tokens. */
  onOpenMemberProfile?: (member: GroupMemberProfileTarget) => void;
  /** Click handler for quoted replies (`msg-reply-quote-*`) to scroll & highlight the original message. */
  onJumpToMessage?: (targetMessageId: number) => void;
  /** Controlled reaction-picker open state (single active picker across the whole timeline). */
  reactionPickerOpen?: () => boolean;
  /** Controlled reaction-picker toggle/close handler (trigger press, pressOutside, Escape, or pick). */
  onReactionPickerOpenChange?: (messageId: number, open: boolean) => void;
  /**
   * Single "who reacted" popover key across the whole timeline (`ConversationScreen` owns one signal,
   * `activeReactionActorsKey`); this bubble's key is `String(message.id)`.
   */
  reactionActorsKey?: () => string | null;
  onReactionActorsKeyChange?: (key: string | null) => void;
  /** RS #426: retry a failed outbound message; when set, the red "Lỗi gửi" status shows a "Thử lại" button. */
  onRetryMessage?: (m: TimelineMessage) => void;
  /** RS #543: conversation avatar/title fallback for `ZaloEcardBubble` when the ecard has no avatar URL. */
  fallbackAvatarUrl?: () => string | null;
  fallbackConversationTitle?: () => string;
  /** RS #543: quick "Gửi lời chúc" action on `ZaloEcardBubble` (prefills birthday wish & focuses composer). */
  onSendBirthdayWish?: (ecard: ExtractedZaloEcard) => void;
  /** RS #543: optional override for `rs.ui.showRecalledOriginal` (defaults to `showRecalledOriginal` from `uiPrefs`). */
  showRecalledOriginal?: () => boolean;
}

function InlineImageAttachment(props: {
  messageId: () => number;
  att: () => ConversationAttachment;
  channel?: () => string | undefined;
  out: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  mediaFailedIds: () => Set<number>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  thumbFailedIds?: () => Set<number>;
  ensureAttachmentThumb?: (attachmentId: number, localPath?: string | null) => void;
  onRetry: (att: ConversationAttachment) => void;
  onOpen: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
  width?: number;
  height?: number;
  roundedClass?: string;
  compact?: boolean;
  moreCount?: () => number;
  moreTestID?: () => string;
}) {
  const imgDecodeError = signal(false);
  // RS #414: the small bubble preview shows the (already small) `thumbnailUrl`; the full-size file is only loaded when
  // there is no usable thumbnail, when it fails to decode, or when the lightbox opens.
  const thumbDecodeError = signal(false);
  let lastAttId = props.att().id;
  let requestedAttId: number | null = null;
  // RS #454: the bubble cache is an LRU (`MAX_RESOLVED_MEDIA`). Late answers of rows that were bound and scrolled away can
  // evict a visible row's photo (or its in-flight answer), and `requestedAttId` alone would leave it on `Đang tải ảnh…`
  // forever. When the cache is FULL and this still-bound row is missing from it, it asks again; `ensure` dedupes in-flight
  // work, and the bound keeps a window of >8 visible photos from ping-ponging.
  const MAX_MEDIA_REREQUESTS = 6;
  let rerequests = 0;
  const thumbUrl = () => {
    const raw = safeMediaUrl(props.att().thumbnailUrl);
    return isWhatsappMediaUrl(raw) ? null : raw;
  };
  const useThumb = () => thumbUrl() !== null && !thumbDecodeError();

  // RS #454 / #554: when the attachment's `thumbnailUrl` is empty or IS the original (`remoteUrl`), the bubble never decodes
  // that full-size image as a preview: it asks the worker for a <=320px `file://` thumbnail, shows the standard-size
  // placeholder meanwhile, and only falls back to the old path when the worker cannot make one (or the file fails to decode).
  // Un-decrypted WhatsApp media (`*.whatsapp.net`) skips `attachmentThumbnail` and decrypts via `ensureAttachmentMedia`.
  const thumbFileError = signal(false);
  const thumbFile = () => props.resolvedThumbs?.()[props.att().id]?.dataUrl ?? null;
  const thumbFailed = () => props.thumbFailedIds?.().has(props.att().id) ?? false;
  const thumbMode = () =>
    props.ensureAttachmentThumb !== undefined &&
    needsLocalThumbnail(props.att(), props.channel?.()) &&
    !thumbFailed() &&
    !thumbFileError();

  effect(() => {
    const a = props.att();
    if (a.id !== lastAttId) {
      lastAttId = a.id;
      requestedAttId = null;
      rerequests = 0;
      imgDecodeError.set(false);
      thumbDecodeError.set(false);
      thumbFileError.set(false);
    }
    if (thumbMode()) {
      // Reads `thumbFile()`: a thumbnail evicted from the LRU is asked for again (cheap: the worker cache answers).
      if (thumbFile() === null) props.ensureAttachmentThumb?.(a.id, a.localPath ?? null);
      return;
    }
    if (a.id > 0 && !useThumb()) {
      if (requestedAttId !== a.id) {
        requestedAttId = a.id;
        props.ensureAttachmentMedia(a);
      } else {
        const cache = props.resolvedMedia();
        if (
          cache[a.id] === undefined &&
          Object.keys(cache).length >= MAX_RESOLVED_MEDIA &&
          !props.mediaFailedIds().has(a.id) &&
          rerequests < MAX_MEDIA_REREQUESTS
        ) {
          rerequests += 1;
          props.ensureAttachmentMedia(a);
        }
      }
    }
  });

  const width = props.width ?? 220;
  const height = props.height ?? 165;
  const radius = props.roundedClass ?? "rounded-[12px]";
  const cached = () => props.resolvedMedia()[props.att().id] ?? null;
  const directRemoteUrl = () => {
    const raw = safeMediaUrl(props.att().remoteUrl);
    return isWhatsappMediaUrl(raw) ? null : raw;
  };
  const fullSrc = () => cached()?.dataUrl ?? directRemoteUrl();
  const src = () => (thumbMode() ? thumbFile() : useThumb() ? thumbUrl() : fullSrc());
  const unfetchable = () => !src() && props.att().id <= 0;
  const failed = () => imgDecodeError() || unfetchable() || (!src() && props.mediaFailedIds().has(props.att().id));
  const loading = () => !src() && !failed();
  const extraCount = () => props.moreCount?.() ?? 0;

  const openTile = () => {
    // RS #454: the lightbox never gets the small thumbnail as its main slide: it takes the full copy (or `""` + `localPath`).
    const url = (thumbMode() ? fullSrc() : src()) ?? "";
    props.onOpen(props.messageId(), props.att(), url, cached()?.localPath ?? props.att().localPath ?? null);
  };

  return (
    <View class={props.compact ? "relative" : "relative mt-1"}>
      <If when={src() !== null && !imgDecodeError()}>
        <Base
          testID={`msg-img-${props.att().id}`}
          accessibilityLabel={props.att().fileName || "Xem ảnh lớn"}
          onPress={openTile}
          class={`overflow-hidden ${radius} cursor-pointer disabled:cursor-default ${FOCUS}`}
        >
          <Image
            src={src() ?? ""}
            style={{ width, height, objectFit: "cover" }}
            class={`${radius} cursor-pointer`}
            onError={() => {
              if (thumbMode()) thumbFileError.set(true);
              else if (useThumb()) thumbDecodeError.set(true);
              else imgDecodeError.set(true);
            }}
          />
        </Base>
      </If>

      <If when={loading()}>
        <View
          testID={`msg-img-loading-${props.att().id}`}
          style={{ width, height: props.compact ? height : 120 }}
          class={`select-none items-center justify-center gap-1.5 ${radius} ${props.out() ? "bg-bubble-user-ink/10" : "bg-inset"}`}
        >
          <Icon name="image" size={18} class={props.out() ? "tint-bubble-user-ink/70" : "tint-ink-tertiary"} />
          <Text class={`select-none text-xs ${props.out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}>Đang tải ảnh…</Text>
        </View>
      </If>

      <If when={failed()}>
        <View
          testID={`msg-img-error-${props.att().id}`}
          style={props.compact ? { width, minHeight: height } : undefined}
          class={`select-none flex-row items-center gap-2 rounded-[10px] border px-2.5 py-2 ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10" : "border-edge bg-inset"}`}
        >
          <Icon name="image" size={16} class={props.out() ? "tint-bubble-user-ink/70" : "tint-ink-secondary"} />
          <View class="min-w-0 flex-1">
            <Text class={`select-none truncate text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink"}`}>
              {props.att().fileName || "[Ảnh]"}
            </Text>
            <Text class={`select-none text-[11px] ${props.out() ? "text-bubble-user-ink/70" : "text-ink-secondary"}`}>
              Không tải được ảnh
            </Text>
          </View>
          <If when={props.att().id > 0 || src() !== null}>
            <Base
              testID={`msg-img-retry-${props.att().id}`}
              accessibilityLabel="Thử tải lại ảnh"
              onPress={() => {
                imgDecodeError.set(false);
                props.onRetry(props.att());
              }}
              class={`rounded-[6px] px-2 py-1 cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS}`}
            >
              <Text class={`select-none text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-accent-text"}`}>Thử lại</Text>
            </Base>
          </If>
        </View>
      </If>

      <If when={extraCount() > 0}>
        <Base
          testID={props.moreTestID?.()}
          accessibilityLabel={`Xem thêm ${extraCount()} ảnh`}
          onPress={openTile}
          style={{ backgroundColor: "rgba(12, 18, 15, 0.58)" }}
          class={`absolute inset-0 items-center justify-center ${radius} cursor-pointer ${FOCUS}`}
        >
          <Text class="select-none text-[18px] font-semibold text-accent-ink tabular-nums">
            {`+${extraCount()}`}
          </Text>
        </Base>
      </If>
    </View>
  );
}

function ImageCollageGrid(props: {
  bubbleId: () => number;
  entries: () => CollageImageEntry[];
  channel?: () => string | undefined;
  out: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  mediaFailedIds: () => Set<number>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  thumbFailedIds?: () => Set<number>;
  ensureAttachmentThumb?: (attachmentId: number, localPath?: string | null) => void;
  onRetry: (att: ConversationAttachment) => void;
  onOpen: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
}) {
  const layout = () => collageLayoutKind(props.entries().length);
  const entryAt = (idx: number): CollageImageEntry => props.entries()[idx] ?? props.entries()[0];

  const renderTile = (idx: number, width: number, height: number, showMore = false) => (
    <InlineImageAttachment
      messageId={() => entryAt(idx).messageId}
      att={() => entryAt(idx).att}
      channel={props.channel}
      out={props.out}
      resolvedMedia={props.resolvedMedia}
      mediaFailedIds={props.mediaFailedIds}
      ensureAttachmentMedia={props.ensureAttachmentMedia}
      resolvedThumbs={props.resolvedThumbs}
      thumbFailedIds={props.thumbFailedIds}
      ensureAttachmentThumb={props.ensureAttachmentThumb}
      onRetry={props.onRetry}
      onOpen={props.onOpen}
      width={width}
      height={height}
      roundedClass="rounded-[10px]"
      compact
      moreCount={showMore ? () => Math.max(0, props.entries().length - 4) : undefined}
      moreTestID={showMore ? () => `msg-collage-more-${props.bubbleId()}` : undefined}
    />
  );

  return (
    <View>
      <If when={layout() === "single"}>
        <InlineImageAttachment
          messageId={() => entryAt(0).messageId}
          att={() => entryAt(0).att}
          channel={props.channel}
          out={props.out}
          resolvedMedia={props.resolvedMedia}
          mediaFailedIds={props.mediaFailedIds}
          ensureAttachmentMedia={props.ensureAttachmentMedia}
          resolvedThumbs={props.resolvedThumbs}
          thumbFailedIds={props.thumbFailedIds}
          ensureAttachmentThumb={props.ensureAttachmentThumb}
          onRetry={props.onRetry}
          onOpen={props.onOpen}
        />
      </If>

      <If when={layout() === "two_col"}>
        <View testID={`msg-collage-${props.bubbleId()}`} class="mt-1 flex-row gap-1">
          {renderTile(0, 132, 132)}
          {renderTile(1, 132, 132)}
        </View>
      </If>

      <If when={layout() === "one_plus_two"}>
        <View testID={`msg-collage-${props.bubbleId()}`} class="mt-1 gap-1">
          {renderTile(0, 268, 140)}
          <View class="flex-row gap-1">
            {renderTile(1, 132, 132)}
            {renderTile(2, 132, 132)}
          </View>
        </View>
      </If>

      <If when={layout() === "grid_2x2" || layout() === "grid_2x2_more"}>
        <View testID={`msg-collage-${props.bubbleId()}`} class="mt-1 gap-1">
          <View class="flex-row gap-1">
            {renderTile(0, 132, 132)}
            {renderTile(1, 132, 132)}
          </View>
          <View class="flex-row gap-1">
            {renderTile(2, 132, 132)}
            {renderTile(3, 132, 132, true)}
          </View>
        </View>
      </If>
    </View>
  );
}

function StickerContent(props: {
  message: () => TimelineMessage;
  channel?: () => string;
  out: () => boolean;
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  ensureAttachmentMedia: (att: ConversationAttachment) => void;
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  thumbFailedIds?: () => Set<number>;
  ensureAttachmentThumb?: (attachmentId: number, localPath?: string | null) => void;
}) {
  const fetchedUrl = signal<string | null>(null);
  let lastMsgId = props.message().id;
  let requestedZalo = false;
  let requestedMediaAttId: number | null = null;
  let requestedThumbAttId: number | null = null;

  const info = () => extractStickerInfo(props.message());
  const stickerAtt = (): ConversationAttachment | null => {
    const atts = props.message().attachments ?? [];
    return atts.find((a) => isStickerAttachment(a)) ?? atts[0] ?? null;
  };
  const isTg = () => isTelegramMediaChannel(props.channel?.() ?? props.message().channel);
  const isTgs = () => isTgsStickerAttachment(stickerAtt());
  const isWebm = () => {
    const att = stickerAtt();
    if (isWebmStickerAttachment(att)) return true;
    const cached = att && att.id > 0 ? props.resolvedMedia()[att.id] : undefined;
    return cached?.mimeType?.toLowerCase() === "video/webm";
  };

  effect(() => {
    const msg = props.message();
    if (msg.id !== lastMsgId) {
      lastMsgId = msg.id;
      requestedZalo = false;
      requestedMediaAttId = null;
      requestedThumbAttId = null;
      fetchedUrl.set(null);
    }
    const cur = info();
    const att = stickerAtt();

    // RS #543: Telegram animated `.tgs` stickers load static thumbnail via `variant: "thumb"`.
    if (isTgs()) {
      if (
        att &&
        att.id > 0 &&
        props.ensureAttachmentThumb !== undefined &&
        !props.resolvedThumbs?.()[att.id] &&
        !props.thumbFailedIds?.().has(att.id) &&
        requestedThumbAttId !== att.id
      ) {
        requestedThumbAttId = att.id;
        props.ensureAttachmentThumb(att.id, att.localPath ?? null);
      }
      return;
    }

    // RS #543: Telegram `.webm` video stickers load `.webm` for inline `<Video muted repeat>` plus thumb poster/fallback.
    if (isWebm()) {
      if (att && att.id > 0) {
        if (!props.resolvedMedia()[att.id] && requestedMediaAttId !== att.id) {
          requestedMediaAttId = att.id;
          props.ensureAttachmentMedia(att);
        }
        if (
          isTg() &&
          props.ensureAttachmentThumb !== undefined &&
          !props.resolvedThumbs?.()[att.id] &&
          !props.thumbFailedIds?.().has(att.id) &&
          requestedThumbAttId !== att.id
        ) {
          requestedThumbAttId = att.id;
          props.ensureAttachmentThumb(att.id, att.localPath ?? null);
        }
      }
      return;
    }

    const isWaSticker = isWhatsappMediaAttachment(att, props.channel?.() ?? msg.channel);
    if (isWaSticker && att && att.id > 0 && !props.resolvedMedia()[att.id] && requestedMediaAttId !== att.id) {
      requestedMediaAttId = att.id;
      props.ensureAttachmentMedia(att);
      return;
    }

    if (cur.url || fetchedUrl()) return;
    if (cur.attachmentId && cur.attachmentId > 0 && !props.resolvedMedia()[cur.attachmentId] && requestedMediaAttId !== cur.attachmentId) {
      if (att) {
        requestedMediaAttId = cur.attachmentId;
        props.ensureAttachmentMedia(att);
      }
    }
    const convId = msg.conversationId;
    if (cur.stickerId && convId && !requestedZalo) {
      requestedZalo = true;
      void (ConversationNetwork.stickerDetail(convId, cur.stickerId) as Promise<ZaloStickerRef | null>)
        .then((res) => {
          const safe = resolveStickerUrl(res);
          if (safe && msg.id === lastMsgId) fetchedUrl.set(safe);
        })
        .catch(() => {});
    }
  });

  const thumbSrc = () => {
    const att = stickerAtt();
    if (!att || att.id <= 0) return null;
    const raw = props.resolvedThumbs?.()[att.id]?.dataUrl ?? null;
    return raw && !failedStickerMediaUrls().has(raw) ? raw : null;
  };

  const webmVideoSrc = () => {
    if (!isWebm()) return null;
    const att = stickerAtt();
    if (!att || att.id <= 0) return null;
    const cached = props.resolvedMedia()[att.id]?.dataUrl ?? null;
    return cached && !failedStickerMediaUrls().has(cached) ? cached : null;
  };

  const resolvedImageSrc = () => {
    if (isTgs()) {
      const t = thumbSrc();
      if (t !== null) return t;
      const curUrl = info().url;
      return curUrl && !/\.tgs(?:[?#]|$)/i.test(curUrl) && !failedStickerMediaUrls().has(curUrl) ? curUrl : null;
    }
    if (isWebm()) {
      return thumbSrc();
    }
    const cur = info();
    const rawCandidate =
      (cur.attachmentId && props.resolvedMedia()[cur.attachmentId]?.dataUrl) ||
      cur.url ||
      fetchedUrl() ||
      thumbSrc();
    const candidate = rawCandidate && !isWhatsappMediaUrl(rawCandidate) ? rawCandidate : null;
    return candidate && !failedStickerMediaUrls().has(candidate) ? candidate : null;
  };

  return (
    <View class="mt-0.5">
      <If when={webmVideoSrc() !== null}>
        <Video
          testID={`msg-sticker-video-${props.message().id}`}
          src={webmVideoSrc() ?? ""}
          poster={thumbSrc() ?? undefined}
          muted
          repeat
          paused={false}
          controls={false}
          style={{ width: 120, height: 120, objectFit: "contain" }}
          class="rounded-[8px]"
          onError={() => markStickerMediaFailed(webmVideoSrc() ?? "")}
        />
      </If>
      <If when={webmVideoSrc() === null && resolvedImageSrc() !== null}>
        <Image
          testID={`msg-sticker-${props.message().id}`}
          src={resolvedImageSrc() ?? ""}
          style={{ width: 120, height: 120, objectFit: "contain" }}
          class="rounded-[8px]"
          onError={() => markStickerMediaFailed(resolvedImageSrc() ?? "")}
        />
      </If>
      <If when={webmVideoSrc() === null && resolvedImageSrc() === null}>
        <View
          testID={`msg-sticker-fallback-${props.message().id}`}
          class={`select-none self-start rounded-[8px] px-2.5 py-1 ${props.out() ? "bg-bubble-user-ink/15" : "bg-inset"}`}
        >
          <Text class={`select-none text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink-secondary"}`}>[Sticker]</Text>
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
  onOpenFolder?: (att: ConversationAttachment) => void;
}) {
  const tint = () => (props.out() ? "tint-bubble-user-ink" : "tint-ink-secondary");
  return (
    <View
      testID={`msg-file-${props.att().id}`}
      class={`select-none mt-1 flex-row items-center gap-1 rounded-[10px] border px-2.5 py-2 ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10" : "border-edge bg-inset"}`}
    >
      {/* RS #438: the body of the card (icon, name, size) opens the file; the three buttons below are explicit. */}
      <Base
        testID={`msg-file-body-${props.att().id}`}
        accessibilityLabel={`Mở tệp ${props.att().fileName || "đính kèm"}`}
        onPress={() => props.onOpen(props.att())}
        class={`min-w-0 flex-1 flex-row items-center gap-2 rounded-[6px] cursor-pointer transition-colors duration-150 ease-out ${FOCUS} ${props.out() ? "hover:bg-bubble-user-ink/10" : "hover:bg-ink/6"}`}
      >
        <Icon name="file-text" size={16} class={tint()} />
        <View class="min-w-0 flex-1">
          <Text class={`select-none truncate text-xs font-medium ${props.out() ? "text-bubble-user-ink" : "text-ink"}`}>
            {props.att().fileName || "Tệp đính kèm"}
          </Text>
          <If when={typeof props.att().sizeBytes === "number" && (props.att().sizeBytes ?? 0) > 0}>
            <Text class={`select-none text-[11px] tabular-nums ${props.out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}>
              {formatBytes(props.att().sizeBytes ?? 0)}
            </Text>
          </If>
        </View>
      </Base>
      <View class="shrink-0 flex-row items-center gap-0.5">
        <IconButton
          testID={`msg-file-open-${props.att().id}`}
          icon="external-link"
          label="Mở tệp"
          tooltip="Mở tệp"
          iconSize={14}
          class="h-7 w-7 rounded-[6px]"
          iconClass={tint()}
          onPress={() => props.onOpen(props.att())}
        />
        <If when={props.onOpenFolder !== undefined}>
          <IconButton
            testID={`msg-file-folder-${props.att().id}`}
            icon="folder-open"
            label="Mở thư mục chứa tệp"
            tooltip="Mở thư mục chứa tệp"
            iconSize={14}
            class="h-7 w-7 rounded-[6px]"
            iconClass={tint()}
            onPress={() => props.onOpenFolder?.(props.att())}
          />
        </If>
        <IconButton
          testID={`msg-file-save-${props.att().id}`}
          icon="download"
          label="Lưu tệp về máy"
          tooltip="Lưu tệp về máy"
          iconSize={14}
          class="h-7 w-7 rounded-[6px]"
          iconClass={tint()}
          onPress={() => props.onSave(props.att())}
        />
      </View>
    </View>
  );
}

function LinkPreviewCard(props: {
  messageId: () => number;
  card: () => ExtractedLinkCard;
  out: () => boolean;
}) {
  const thumbError = signal(false);
  let lastThumb: string | null = props.card().thumbnailUrl;

  effect(() => {
    const next = props.card().thumbnailUrl;
    if (next !== lastThumb) {
      lastThumb = next;
      thumbError.set(false);
    }
  });

  return (
    <Base
      testID={`msg-link-card-${props.messageId()}`}
      accessibilityLabel={`Mở liên kết ${props.card().title}`}
      onPress={() => {
        void openExternalUrl(props.card().url);
      }}
      class={`mt-1.5 w-full flex-row items-start gap-2.5 rounded-[10px] border px-3 py-2.5 cursor-pointer transition-colors duration-150 ease-out ${FOCUS} ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10 hover:bg-bubble-user-ink/15" : "border-edge bg-inset hover:bg-ink/6"}`}
    >
      <If when={props.card().thumbnailUrl !== null && !thumbError()}>
        <Image
          testID={`msg-link-card-thumb-${props.messageId()}`}
          src={props.card().thumbnailUrl ?? ""}
          style={{ width: 60, height: 60, objectFit: "cover" }}
          class="shrink-0 rounded-[8px]"
          onError={() => thumbError.set(true)}
        />
      </If>
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center justify-between gap-1.5">
          <View class="min-w-0 flex-1 flex-row items-center gap-1">
            <Icon
              name="globe"
              size={11}
              class={props.out() ? "shrink-0 tint-bubble-user-ink/75" : "shrink-0 tint-ink-tertiary"}
            />
            <Text
              class={`select-none truncate text-[11px] font-medium ${props.out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}
            >
              {props.card().domain || "Liên kết"}
            </Text>
          </View>
          <Icon
            name="external-link"
            size={12}
            class={props.out() ? "shrink-0 tint-bubble-user-ink/80" : "shrink-0 tint-accent-text"}
          />
        </View>
        <Text
          class={`line-clamp-2 text-xs font-semibold leading-[1.35] ${props.out() ? "text-bubble-user-ink" : "text-ink"}`}
        >
          {props.card().title}
        </Text>
        <If when={props.card().description !== null}>
          <Text
            class={`line-clamp-2 text-[11px] leading-[1.35] ${props.out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}
          >
            {props.card().description ?? ""}
          </Text>
        </If>
        <Text
          class={`truncate text-[11px] underline ${props.out() ? "text-accent-text" : "text-accent-text"}`}
        >
          {shortenDisplayUrl(props.card().url)}
        </Text>
      </View>
    </Base>
  );
}

function ZaloCallCard(props: {
  messageId: () => number;
  call: () => ExtractedCallInfo;
  out: () => boolean;
}) {
  const missed = () => props.call().kind === "missed";
  return (
    <View
      testID={`msg-call-card-${props.messageId()}`}
      class={`select-none mt-1 flex-row items-center gap-2.5 rounded-[10px] border px-3 py-2 ${props.out() ? "border-bubble-user-ink/20 bg-bubble-user-ink/10" : "border-edge bg-inset"}`}
    >
      <View
        class={`h-8 w-8 shrink-0 items-center justify-center rounded-full ${missed() ? "bg-danger/15" : props.out() ? "bg-bubble-user-ink/15" : "bg-accent/15"}`}
      >
        <Icon
          name={missed() ? "phone-missed" : props.call().isVideo ? "video" : "phone"}
          size={15}
          class={missed() ? "tint-danger" : props.out() ? "tint-bubble-user-ink" : "tint-accent-text"}
        />
      </View>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text
          class={`select-none truncate text-xs font-semibold ${missed() ? "text-danger" : props.out() ? "text-bubble-user-ink" : "text-ink"}`}
        >
          {props.call().title}
        </Text>
        <Text
          class={`select-none truncate text-[11px] tabular-nums ${props.out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}
        >
          {props.call().subtitle}
        </Text>
      </View>
    </View>
  );
}

/**
 * RS #543: Atelier-styled Zalo birthday / greeting ecard (`chat.ecard`) rendered cleanly with its banner image,
 * round avatar (upgraded to HTTPS, falling back to conversation avatar or initials), title, `notifyTxt` description,
 * and quick "Gửi lời chúc" action — never a raw web LinkCard or repeated customer text.
 */
function ZaloEcardBubble(props: {
  messageId: () => number;
  ecard: () => ExtractedZaloEcard;
  fallbackAvatarUrl?: () => string | null;
  fallbackName?: () => string;
  onSendWish?: (ecard: ExtractedZaloEcard) => void;
}) {
  const bannerSrc = () => {
    const u = props.ecard().bannerUrl;
    return u !== null && !failedEcardBannerUrls().has(u) ? u : null;
  };
  const subtitle = () => {
    const e = props.ecard();
    const primary = e.notifyText;
    if (primary !== null && primary !== e.title) return primary;
    const desc = e.description;
    if (desc !== null && desc !== e.title && desc.toLowerCase() !== "hãy gửi lời chúc tốt đẹp!") return desc;
    return null;
  };
  const avatarUrl = () => props.ecard().avatarUrl ?? props.fallbackAvatarUrl?.() ?? null;
  const avatarName = () => props.fallbackName?.()?.trim() || props.ecard().title;

  return (
    <View
      testID={`msg-ecard-${props.messageId()}`}
      class="w-[288px] max-w-full overflow-hidden rounded-[14px] border border-edge bg-card"
    >
      <If when={bannerSrc() !== null}>
        <Image
          testID={`msg-ecard-banner-${props.messageId()}`}
          src={bannerSrc() ?? ""}
          style={{ width: 288, height: 136, objectFit: "cover" }}
          onError={() => markEcardBannerFailed(bannerSrc() ?? "")}
        />
      </If>
      <View class="gap-2.5 p-3">
        <View class="flex-row items-center gap-2.5">
          <AvatarCircle
            testID={`msg-ecard-avatar-${props.messageId()}`}
            size={40}
            name={avatarName()}
            url={avatarUrl()}
            seed={props.ecard().title}
          />
          <View class="min-w-0 flex-1 gap-0.5">
            <Text testID={`msg-ecard-title-${props.messageId()}`} class="text-[13px] font-semibold leading-[1.35] text-ink">
              {props.ecard().title}
            </Text>
            <If when={subtitle() !== null}>
              <Text testID={`msg-ecard-desc-${props.messageId()}`} class="text-xs leading-[1.4] text-ink-secondary">
                {subtitle() ?? ""}
              </Text>
            </If>
          </View>
        </View>
        <If when={props.onSendWish !== undefined}>
          <Base
            testID={`msg-ecard-wish-${props.messageId()}`}
            accessibilityLabel="Gửi lời chúc"
            onPress={() => props.onSendWish?.(props.ecard())}
            class={`h-8 w-full flex-row items-center justify-center gap-1.5 rounded-[8px] bg-accent px-3 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-accent/90 active:bg-accent/80 ${PRESS_SCALE} ${FOCUS}`}
          >
            <Icon name="sparkles" size={14} class="tint-accent-ink" />
            <Text class="select-none text-xs font-medium text-accent-ink">Gửi lời chúc</Text>
          </Base>
        </If>
      </View>
    </View>
  );
}

function replySnippet(target: ConversationReplyTarget): string {
  const txt = target.textContent?.trim();
  if (txt) return formatEmoticons(txt);
  const ct = (target.mediaType || target.contentType || "").toLowerCase();
  if (ct.includes("image") || ct.includes("photo")) return "[Ảnh]";
  if (ct.includes("sticker")) return "[Sticker]";
  if (ct.includes("video")) return "[Video]";
  if (ct.includes("file")) return "[Tệp]";
  return "[Tin nhắn]";
}

interface RenderMentionPart {
  key: string;
  kind: "text" | "mention" | "link";
  text: string;
  href: string;
  linkIndex: number;
  mentionIndex: number;
  identityId: number | null;
  externalId: string | null;
  displayName: string;
  isAll: boolean;
}

/**
 * A single timeline message bubble (or coalesced multi-image collage album) with Atelier/WhatsApp theme tokens,
 * native selectable text, multi-platform Link Preview Cards & inline clickable URLs, Zalo call cards,
 * emoticon rendering across channels, clickable `@mention`/sender profile triggers, clickable reply-quote jump,
 * inline media/sticker/file rendering, recalled state, reactions and Lucide IconButton actions.
 */
/** Corner radius of the sender-side corner that joins two bubbles of one run. */
export const CLUSTER_JOIN_RADIUS = 4;

export function MessageBubble(props: MessageBubbleProps) {
  const r = props.row;
  const reactOpen = () => props.reactionPickerOpen?.() ?? false;
  const setReactOpen = (next: boolean) => {
    props.onReactionPickerOpenChange?.(r().id, next);
  };
  const out = () => r().direction === "outbound";
  const recalled = () => isRecalledMessage(r());
  const canReact = () => canReactMessage(r());
  const actorsKey = () => String(r().id);
  const actorsOpen = () => (props.reactionActorsKey?.() ?? null) === actorsKey();
  const replyObj = (): ConversationReplyTarget | null => r().replyTarget ?? r().replyTo ?? null;
  const replyTargetId = (): number | null => {
    const id = replyObj()?.messageId ?? r().replyToMessageId ?? null;
    return typeof id === "number" && Number.isFinite(id) && id > 0 ? id : null;
  };
  const sticker = () => !recalled() && isStickerMessage(r());
  const ecard = (): ExtractedZaloEcard | null => (recalled() ? null : extractZaloEcard(r()));
  const callInfo = (): ExtractedCallInfo | null => (recalled() || ecard() !== null ? null : extractZaloCallInfo(r()));
  const linkCard = (): ExtractedLinkCard | null => (recalled() || ecard() !== null ? null : extractMessageLinkCard(r()));
  // RS #543: recalled original content (text and/or media) shown when `rs.ui.showRecalledOriginal` is enabled.
  const recalledText = () => (recalled() ? recalledOriginalText(r()) : "");
  const recalledIsSticker = () => recalled() && isStickerMessage(r());
  const recalledImgs = (): CollageImageEntry[] =>
    recalled() && !recalledIsSticker()
      ? recalledImageAttachments(r()).map((att) => ({ messageId: r().id, att, occurredAt: r().occurredAt }))
      : [];
  const recalledVideos = () =>
    !recalled() || recalledIsSticker() || props.onOpenVideo === undefined
      ? []
      : (r().attachments ?? []).filter((a) => isVideoAttachment(a) && !isTextOrLinkAttachment(a));
  const recalledFiles = () =>
    !recalled() || recalledIsSticker()
      ? []
      : (r().attachments ?? []).filter(
          (a) =>
            !isImageAttachment(a) &&
            !isStickerAttachment(a) &&
            !isTextOrLinkAttachment(a) &&
            !(props.onOpenVideo !== undefined && isVideoAttachment(a)),
        );
  const hasRecalledMedia = () =>
    recalledIsSticker() || recalledImgs().length > 0 || recalledVideos().length > 0 || recalledFiles().length > 0;
  const showRecalledOriginal = () =>
    props.showRecalledOriginal !== undefined ? props.showRecalledOriginal() : showRecalledOriginalPref();
  const showRecalledContent = () =>
    recalled() && showRecalledOriginal() && (recalledText() !== "" || hasRecalledMedia());
  // #446: `messageImageAttachments` falls back to `content.href/thumb` for a photo row that has no image attachment.
  const imageEntries = (): CollageImageEntry[] => {
    if (recalled() || sticker() || ecard() !== null) return [];
    if (props.collageImages) return props.collageImages();
    return messageImageAttachments(r()).map((att) => ({ messageId: r().id, att, occurredAt: r().occurredAt }));
  };
  // RS #526: a video is a preview + play button + viewer (never a file card) as soon as the screen can open the viewer.
  const videoAtts = () =>
    recalled() || sticker() || ecard() !== null || props.onOpenVideo === undefined
      ? []
      : (r().attachments ?? []).filter((a) => isVideoAttachment(a) && !isTextOrLinkAttachment(a));
  const fileAtts = () =>
    recalled() || sticker() || ecard() !== null
      ? []
      : (r().attachments ?? []).filter(
          (a) =>
            !isImageAttachment(a) &&
            !isStickerAttachment(a) &&
            !isTextOrLinkAttachment(a) &&
            !isLinkShadowAttachment(a, linkCard()) &&
            !(props.onOpenVideo !== undefined && isVideoAttachment(a)),
        );
  const hasRenderedMedia = () =>
    sticker() ||
    ecard() !== null ||
    imageEntries().length > 0 ||
    videoAtts().length > 0 ||
    fileAtts().length > 0 ||
    callInfo() !== null ||
    linkCard() !== null;
  const trimmedText = () => r().textContent?.trim() ?? "";

  const parsedBody = (): { tokens: InlineMessageToken[]; hasMention: boolean; hasLink: boolean } => {
    const text = r().textContent ?? "";
    if (trimmedText() === "") return { tokens: [], hasMention: false, hasLink: false };
    return tokenizeTextWithLinksAndMentions(text, extractMessageMentions(r()));
  };

  // Text split around `@mention` & inline URL ranges (plain parts word-split for flex-wrap); null when no `@mentions`.
  const mentionParts = (): RenderMentionPart[] | null => {
    const parsed = parsedBody();
    if (!parsed.hasMention) return null;
    const parts: RenderMentionPart[] = [];
    for (const tok of parsed.tokens) {
      if (tok.kind === "mention") {
        parts.push({
          key: String(parts.length),
          kind: "mention",
          text: tok.text,
          href: "",
          linkIndex: -1,
          mentionIndex: tok.mentionIndex,
          identityId: tok.identityId,
          externalId: tok.externalId,
          displayName: tok.displayName,
          isAll: tok.isAll,
        });
      } else if (tok.kind === "link") {
        parts.push({
          key: String(parts.length),
          kind: "link",
          text: tok.display,
          href: tok.href,
          linkIndex: tok.linkIndex,
          mentionIndex: -1,
          identityId: null,
          externalId: null,
          displayName: "",
          isAll: false,
        });
      } else {
        const pieces = tok.text.match(/\S+\s*|\s+/g) ?? [];
        for (const piece of pieces) {
          parts.push({
            key: String(parts.length),
            kind: "text",
            text: piece,
            href: "",
            linkIndex: -1,
            mentionIndex: -1,
            identityId: null,
            externalId: null,
            displayName: "",
            isAll: false,
          });
        }
      }
    }
    return parts;
  };
  const channel = () => r().channel || props.fallbackChannel();
  const reactions = () => r().reactions ?? [];
  const footerTime = () => hhmm(props.displayTimestamp?.() ?? r().occurredAt);
  const continuation = () => props.isClusterContinuation?.() ?? false;
  const clusterEnd = () => props.isClusterEnd?.() ?? true;
  /** Seamless cluster: the sender-side corner touching a neighbour of the same run is squared to 4px (the other corners stay 18px). */
  const clusterCorners = () => {
    const side = out() ? "Right" : "Left";
    const style: Record<string, number> = {};
    if (continuation()) style[`borderTop${side}Radius`] = CLUSTER_JOIN_RADIUS;
    if (!clusterEnd()) style[`borderBottom${side}Radius`] = CLUSTER_JOIN_RADIUS;
    return style;
  };
  const statusKind = () => outboundStatusKind(r());
  const emailMeta = () => (channel() === "email" ? parseEmailMessageMeta(r()) : null);
  const senderName = () => (r().senderDisplayName ?? "").trim();
  const showAvatarColumn = () => !out() && props.isGroup();
  const senderSeed = () => {
    const row = r() as TimelineMessageWithSender;
    return typeof row.senderIdentityId === "number" ? `id:${row.senderIdentityId}` : senderName();
  };

  const openSenderProfile = () => {
    const row = r() as TimelineMessageWithSender;
    const name = (row.senderDisplayName ?? "").trim();
    if (name === "") return;
    props.onOpenMemberProfile?.({
      conversationId: row.conversationId ?? 0,
      channel: channel(),
      accountId: row.channelAccountId ?? null,
      identityId: typeof row.senderIdentityId === "number" ? row.senderIdentityId : null,
      externalId: typeof row.senderExternalId === "string" && row.senderExternalId.trim() !== "" ? row.senderExternalId : null,
      displayName: name,
      avatarUrl: row.senderAvatarUrl ?? null,
    });
  };

  /** The sender of the quoted message in a reply, when the core says who it is (group chats): same profile card as the bubble sender. */
  const quotedSenderName = () => (replyObj()?.senderDisplayName ?? "").trim();
  const canOpenQuotedSender = () =>
    quotedSenderName() !== "" &&
    (props.isGroup() || typeof replyObj()?.senderIdentityId === "number" || (replyObj()?.senderExternalId ?? "") !== "");
  const openQuotedSenderProfile = () => {
    const quote = replyObj();
    const name = quotedSenderName();
    if (!quote || name === "") return;
    const row = r() as TimelineMessageWithSender;
    props.onOpenMemberProfile?.({
      conversationId: row.conversationId ?? 0,
      channel: channel(),
      accountId: row.channelAccountId ?? null,
      identityId: typeof quote.senderIdentityId === "number" ? quote.senderIdentityId : null,
      externalId: typeof quote.senderExternalId === "string" && quote.senderExternalId.trim() !== "" ? quote.senderExternalId : null,
      displayName: name,
      avatarUrl: quote.senderAvatarUrl ?? null,
    });
  };

  const openMentionProfile = (part: RenderMentionPart) => {
    if (part.isAll) return;
    const row = r() as TimelineMessageWithSender;
    props.onOpenMemberProfile?.({
      conversationId: row.conversationId ?? 0,
      channel: channel(),
      accountId: row.channelAccountId ?? null,
      identityId: part.identityId,
      externalId: part.externalId,
      displayName: part.displayName || part.text.replace(/^@/, "").trim(),
      avatarUrl: null,
    });
  };

  return (
    <View
      testID={`msg-row-${r().id}`}
      class={`group/msg px-4 ${continuation() ? "pt-0.5 pb-0.5" : "pt-2.5 pb-0.5"}`}
    >
     {/* RS #543: Centered Atelier card for Zalo birthday/greeting ecards (`chat.ecard`). */}
     <If when={ecard() !== null}>
       <View class="items-center py-1">
         <View
           testID={`msg-bubble-${r().id}`}
           class={`items-center gap-1 rounded-[16px] ${props.isHighlighted() ? "border-2 border-focus p-0.5" : ""}`}
         >
           <ZaloEcardBubble
             messageId={() => r().id}
             ecard={() => ecard()!}
             fallbackAvatarUrl={props.fallbackAvatarUrl}
             fallbackName={props.fallbackConversationTitle}
             onSendWish={props.onSendBirthdayWish}
           />
           <Text class="select-none text-[11px] tabular-nums text-ink-tertiary">{footerTime()}</Text>
         </View>
       </View>
     </If>

     <If when={ecard() === null}>
     <View class={`flex-row gap-2 ${out() ? "justify-end" : "justify-start"}`}>
      {/* Left column of incoming group messages: sender avatar once per cluster, else a 28px spacer so bubbles align */}
      <If when={showAvatarColumn()}>
        <View testID={`msg-avatar-col-${r().id}`} class="min-h-[1px] w-7 shrink-0 self-start">
          <If when={!continuation() && senderName() !== ""}>
            <SenderAvatar
              testID={`msg-sender-avatar-${r().id}`}
              name={senderName()}
              url={(r() as TimelineMessageWithSender).senderAvatarUrl ?? null}
              seed={senderSeed()}
              size={28}
              onPress={openSenderProfile}
            />
          </If>
        </View>
      </If>
      <View class={`min-w-0 flex-1 ${out() ? "items-end" : "items-start"}`}>
      {/* Clickable sender name for group chats (Zalo, WhatsApp, Messenger, Telegram) */}
      <If when={!out() && props.isGroup() && !continuation() && senderName() !== ""}>
        <Base
          testID={`msg-sender-${r().id}`}
          accessibilityLabel={`Xem thông tin ${r().senderDisplayName ?? ""}`}
          onPress={openSenderProfile}
          class={`select-none mb-0.5 self-start rounded-[4px] px-1 py-0.5 cursor-pointer transition duration-150 ease-out hover:bg-ink/6 active:scale-[0.98] motion-reduce:active:scale-100 ${FOCUS}`}
        >
          <Text class="select-none text-[11px] font-medium text-ink-secondary">
            {r().senderDisplayName ?? ""}
          </Text>
        </Base>
      </If>

      {/* Bubble + hover/focus/popover action bar in one horizontal row (0 extra vertical height) */}
      <View class={`relative w-full items-center gap-1.5 justify-start ${out() ? "flex-row-reverse" : "flex-row"}`}>
      <View
        testID={`msg-bubble-${r().id}`}
        style={clusterCorners()}
        class={`max-w-[74%] rounded-(--radius-bubble) px-3 py-2 ${out() ? "bg-bubble-user" : "bg-menu"} ${props.isHighlighted() ? "border-2 border-focus" : out() ? "border border-bubble-user-edge" : "border border-edge"}`}
      >
        {/* RS #571: Compact email_thread header parsed safely from messages.content_json (0 per-row signals) */}
        <If when={!recalled() && emailMeta() !== null}>
          <View
            testID={`msg-email-header-${r().id}`}
            class={`mb-1.5 gap-0.5 border-b pb-1.5 ${out() ? "border-bubble-user-ink/15" : "border-edge"}`}
          >
            <If when={emailMeta()?.subject !== null}>
              <View class="flex-row items-center gap-1.5">
                <Icon
                  name="mail"
                  size={12}
                  class={out() ? "shrink-0 tint-bubble-user-ink/80" : "shrink-0 tint-accent-text"}
                />
                <Text
                  testID={`msg-email-subject-${r().id}`}
                  class={`min-w-0 flex-1 text-xs font-semibold ${out() ? "text-bubble-user-ink" : "text-ink"}`}
                >
                  {emailMeta()?.subject ?? ""}
                </Text>
              </View>
            </If>
            <If when={emailMeta()?.from !== null || emailMeta()?.to !== null}>
              <Text
                testID={`msg-email-meta-${r().id}`}
                class={`truncate text-[11px] ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}
              >
                {[
                  emailMeta()?.from ? `Từ: ${emailMeta()!.from}` : null,
                  emailMeta()?.to ? `Đến: ${emailMeta()!.to}` : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </If>
            <If when={emailMeta()?.cc !== null}>
              <Text
                testID={`msg-email-cc-${r().id}`}
                class={`truncate text-[11px] ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}
              >
                {`CC: ${emailMeta()?.cc ?? ""}`}
              </Text>
            </If>
          </View>
        </If>

        {/* Reply quote: the sender name opens the member profile card (group chats); the frame/snippet jumps to the original message */}
        <If when={!recalled() && replyObj() !== null}>
          <View
            testID={`msg-reply-frame-${r().id}`}
            class={`mb-1.5 w-full items-start rounded-[8px] border-l-2 ${out() ? "border-bubble-user-ink/60 bg-bubble-user-ink/10" : "border-accent bg-inset"}`}
          >
            <If when={canOpenQuotedSender()}>
              <Base
                testID={`msg-reply-sender-${r().id}`}
                accessibilityLabel={`Xem thông tin ${quotedSenderName()}`}
                onPress={openQuotedSenderProfile}
                class={`select-none ml-1 mt-0.5 self-start rounded-[4px] px-1.5 py-0.5 cursor-pointer transition duration-150 ease-out active:scale-[0.98] motion-reduce:active:scale-100 ${out() ? "hover:bg-bubble-user-ink/15" : "hover:bg-ink/8"} ${FOCUS}`}
              >
                <Text class={`select-none truncate text-[11px] font-semibold ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
                  {quotedSenderName()}
                </Text>
              </Base>
            </If>
            <Base
              testID={`msg-reply-quote-${r().id}`}
              accessibilityLabel={`Đi tới tin nhắn gốc của ${replyObj()?.senderDisplayName || "tin nhắn"}`}
              disabled={replyTargetId() === null}
              onPress={() => {
                const targetId = replyTargetId();
                if (targetId !== null) props.onJumpToMessage?.(targetId);
              }}
              class={`select-none w-full items-start rounded-[8px] px-2.5 py-1 cursor-pointer transition-colors duration-150 ease-out disabled:cursor-default ${FOCUS} ${out() ? "hover:bg-bubble-user-ink/15" : "hover:bg-ink/8"}`}
            >
              <If when={!canOpenQuotedSender()}>
                <Text class={`select-none truncate text-[11px] font-semibold ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
                  {replyObj()?.senderDisplayName || "Trả lời tin nhắn"}
                </Text>
              </If>
              <Text class={`select-none truncate text-xs ${out() ? "text-bubble-user-ink/80" : "text-ink-secondary"}`}>
                {replyObj() ? replySnippet(replyObj()!) : ""}
              </Text>
            </Base>
          </View>
        </If>

        {/* Recalled notice / RS #543 italic + strikethrough original content */}
        <If when={recalled() && !showRecalledContent()}>
          <Text
            testID={`msg-recalled-${r().id}`}
            class={`select-none text-[13px] italic ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}
          >
            Tin nhắn đã được thu hồi
          </Text>
        </If>
        <If when={showRecalledContent()}>
          <View testID={`msg-recalled-${r().id}`} class="gap-1">
            <View testID={`msg-recalled-badge-${r().id}`} class="select-none flex-row items-center gap-1">
              <Icon name="rotate-ccw" size={11} class={out() ? "tint-bubble-user-ink/65" : "tint-ink-tertiary"} />
              <Text class={`select-none text-[11px] font-medium italic ${out() ? "text-bubble-user-ink/70" : "text-ink-tertiary"}`}>
                Đã thu hồi
              </Text>
            </View>
            <If when={hasRecalledMedia()}>
              <View testID={`msg-recalled-media-${r().id}`} class="opacity-60">
                <If when={recalledIsSticker()}>
                  <StickerContent
                    message={r}
                    channel={channel}
                    out={out}
                    resolvedMedia={props.resolvedMedia}
                    ensureAttachmentMedia={props.ensureAttachmentMedia}
                    resolvedThumbs={props.resolvedThumbs}
                    thumbFailedIds={props.thumbFailedIds}
                    ensureAttachmentThumb={props.ensureAttachmentThumb}
                  />
                </If>
                <If when={recalledImgs().length > 0}>
                  <ImageCollageGrid
                    bubbleId={() => r().id}
                    entries={recalledImgs}
                    channel={() => r().channel}
                    out={out}
                    resolvedMedia={props.resolvedMedia}
                    mediaFailedIds={props.mediaFailedIds}
                    ensureAttachmentMedia={props.ensureAttachmentMedia}
                    resolvedThumbs={props.resolvedThumbs}
                    thumbFailedIds={props.thumbFailedIds}
                    ensureAttachmentThumb={props.ensureAttachmentThumb}
                    onRetry={props.onRetryAttachmentMedia}
                    onOpen={props.onOpenGallery}
                  />
                </If>
                <If when={recalledVideos().length > 0}>
                  <View class="gap-1.5">
                    <Each of={recalledVideos()} key={(a) => String(a.id)}>
                      {(att) => (
                        <VideoBubble
                          att={att}
                          content={() => r().content}
                          out={out}
                          resolvedThumbs={props.resolvedThumbs}
                          thumbFailedIds={props.thumbFailedIds}
                          ensureAttachmentThumb={props.ensureAttachmentThumb}
                          isTelegram={() => isTelegramMediaChannel(channel())}
                          onOpen={(a) => props.onOpenVideo?.(r().id, a)}
                        />
                      )}
                    </Each>
                  </View>
                </If>
                <If when={recalledFiles().length > 0}>
                  <View class="gap-1.5">
                    <Each of={recalledFiles()} key={(a) => String(a.id)}>
                      {(att) => (
                        <FileAttachmentCard
                          att={att}
                          out={out}
                          onOpen={props.onOpenAttachmentFile}
                          onSave={props.onSaveAttachment}
                          onOpenFolder={props.onOpenAttachmentFolder}
                        />
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </If>
            <If when={recalledText() !== ""}>
              <View selectable>
                <Text
                  testID={`msg-recalled-text-${r().id}`}
                  class={`text-[13px] leading-[1.45] italic line-through ${out() ? "text-bubble-user-ink/70" : "text-ink-secondary"}`}
                >
                  {formatEmoticons(recalledText())}
                </Text>
              </View>
            </If>
          </View>
        </If>

        {/* Sticker */}
        <If when={sticker()}>
          <StickerContent
            message={r}
            channel={channel}
            out={out}
            resolvedMedia={props.resolvedMedia}
            ensureAttachmentMedia={props.ensureAttachmentMedia}
            resolvedThumbs={props.resolvedThumbs}
            thumbFailedIds={props.thumbFailedIds}
            ensureAttachmentThumb={props.ensureAttachmentThumb}
          />
        </If>

        {/* Inline single image or multi-image collage grid (1, 2-col, 1+2, 2x2, 2x2 +N) */}
        <If when={imageEntries().length > 0}>
          <ImageCollageGrid
            bubbleId={() => r().id}
            entries={imageEntries}
            channel={() => r().channel}
            out={out}
            resolvedMedia={props.resolvedMedia}
            mediaFailedIds={props.mediaFailedIds}
            ensureAttachmentMedia={props.ensureAttachmentMedia}
            resolvedThumbs={props.resolvedThumbs}
            thumbFailedIds={props.thumbFailedIds}
            ensureAttachmentThumb={props.ensureAttachmentThumb}
            onRetry={props.onRetryAttachmentMedia}
            onOpen={props.onOpenGallery}
          />
        </If>

        {/* RS #526 / #543: video previews (thumbnail / Telegram variant="thumb", play button, duration, size) */}
        <If when={videoAtts().length > 0}>
          <View class="gap-1.5">
            <Each of={videoAtts()} key={(a) => String(a.id)}>
              {(att) => (
                <VideoBubble
                  att={att}
                  content={() => r().content}
                  out={out}
                  resolvedThumbs={props.resolvedThumbs}
                  thumbFailedIds={props.thumbFailedIds}
                  ensureAttachmentThumb={props.ensureAttachmentThumb}
                  isTelegram={() => isTelegramMediaChannel(channel())}
                  onOpen={(a) => props.onOpenVideo?.(r().id, a)}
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
                  onOpenFolder={props.onOpenAttachmentFolder}
                />
              )}
            </Each>
          </View>
        </If>

        {/* Zalo call card (`recommened.calltime` / `recommened.misscall`) */}
        <If when={callInfo() !== null}>
          <ZaloCallCard messageId={() => r().id} call={() => callInfo()!} out={out} />
        </If>

        {/* Native selectable text body (plain text, clickable inline URLs, and clickable `@mentions`) */}
        <If when={!recalled() && (trimmedText() !== "" || !hasRenderedMedia())}>
          <View selectable testID={`msg-selectable-${r().id}`}>
            <If when={mentionParts() === null && !parsedBody().hasLink}>
              <Text
                testID={`msg-body-${r().id}`}
                class={`${hasRenderedMedia() && linkCard() === null ? "mt-1.5" : ""} text-[13px] leading-[1.45] ${out() ? "text-bubble-user-ink" : "text-ink"}`}
              >
                {trimmedText() !== "" ? formatEmoticons(r().textContent ?? "") : bodyOf(r())}
              </Text>
            </If>

            {/* Plain message with clickable inline HTTP(S)/www URLs (wrapping natively & selectable as one paragraph) */}
            <If when={mentionParts() === null && parsedBody().hasLink}>
              <Text
                testID={`msg-body-${r().id}`}
                class={`${hasRenderedMedia() && linkCard() === null ? "mt-1.5" : ""} text-[13px] leading-[1.45] ${out() ? "text-bubble-user-ink" : "text-ink"}`}
              >
                <Each of={parsedBody().tokens} key={(t) => t.key}>
                  {(tok) => {
                    const isLink = () => tok().kind === "link";
                    return (
                      <Text
                        testID={
                          isLink()
                            ? `msg-link-${r().id}-${(tok() as Extract<InlineMessageToken, { kind: "link" }>).linkIndex}`
                            : undefined
                        }
                        onPress={
                          isLink()
                            ? () => {
                                const cur = tok();
                                if (cur.kind === "link") void openExternalUrl(cur.href);
                              }
                            : undefined
                        }
                        class={
                          isLink()
                            ? "select-none text-[13px] leading-[1.45] text-accent-text underline cursor-pointer transition-colors duration-150 ease-out"
                            : undefined
                        }
                      >
                        {isLink()
                          ? (tok() as Extract<InlineMessageToken, { kind: "link" }>).display
                          : tok().kind === "text"
                            ? (tok() as Extract<InlineMessageToken, { kind: "text" }>).text
                            : ""}
                      </Text>
                    );
                  }}
                </Each>
              </Text>
            </If>

            {/* A group message with @mentions (and optional inline URLs): member mentions open profile, URLs open safely. */}
            <If when={mentionParts() !== null}>
              <View
                testID={`msg-mentions-${r().id}`}
                class={`${hasRenderedMedia() && linkCard() === null ? "mt-1.5" : ""} flex-row flex-wrap items-baseline`}
              >
                <Each of={mentionParts() ?? []} key={(p) => p.key}>
                  {(p) => {
                    const mentionTestID = () =>
                      p().mentionIndex === 0 ? `msg-mention-${r().id}` : `msg-mention-${r().id}-${p().mentionIndex}`;
                    return (
                      <View class="flex-row">
                        <If when={p().kind === "mention" && !p().isAll}>
                          <Base
                            testID={mentionTestID()}
                            accessibilityLabel={`Xem thông tin ${p().displayName || p().text.replace(/^@/, "")}`}
                            onPress={() => openMentionProfile(p())}
                            class={`select-none rounded-[5px] px-1 cursor-pointer font-semibold transition duration-150 ease-out active:scale-[0.98] motion-reduce:active:scale-100 ${
                              out()
                                ? "bg-bubble-user-ink/15 hover:bg-bubble-user-ink/25 text-bubble-user-ink"
                                : "bg-accent/12 hover:bg-accent/20 text-accent-text"
                            } ${FOCUS}`}
                          >
                            <Text class={`select-none text-[13px] leading-[1.45] font-semibold ${out() ? "text-bubble-user-ink" : "text-accent-text"}`}>
                              {p().text}
                            </Text>
                          </Base>
                        </If>
                        <If when={p().kind === "mention" && p().isAll}>
                          <View
                            testID={mentionTestID()}
                            accessibilityLabel="Nhắc tất cả thành viên"
                            class={`select-none rounded-[5px] px-1 ${out() ? "bg-bubble-user-ink/10" : "bg-ink/8"}`}
                          >
                            <Text class={`select-none text-[13px] leading-[1.45] font-semibold ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
                              {p().text}
                            </Text>
                          </View>
                        </If>
                        <If when={p().kind === "link"}>
                          <Text
                            testID={`msg-link-${r().id}-${p().linkIndex}`}
                            onPress={() => {
                              void openExternalUrl(p().href);
                            }}
                            class="select-none text-[13px] leading-[1.45] text-accent-text underline cursor-pointer transition-colors duration-150 ease-out"
                          >
                            {p().text}
                          </Text>
                        </If>
                        <If when={p().kind === "text"}>
                          <Text class={`text-[13px] leading-[1.45] ${out() ? "text-bubble-user-ink" : "text-ink"}`}>
                            {p().text}
                          </Text>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </If>
          </View>
        </If>

        {/* Multi-platform Link Preview Card (Zalo, Facebook Messenger, WhatsApp, Email) */}
        <If when={linkCard() !== null}>
          <LinkPreviewCard messageId={() => r().id} card={() => linkCard()!} out={out} />
        </If>

        {/* Flag only messages whose stored text had invalid UTF-8 bytes */}
        <If when={!recalled() && r().errorMessage === "invalid_utf8"}>
          <Text
            testID={`msg-invalid-utf8-${r().id}`}
            class={`select-none mt-1 text-[11px] italic ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}
          >
            Tin nhắn có ký tự lỗi mã hóa
          </Text>
        </If>

        {/* Footer: channel badge, pinned indicator, time (excluded from text selection) */}
        <View class="select-none mt-1 flex-row items-center justify-end gap-1.5">
          <If when={channel() !== "" && (props.showChannelChip?.() ?? true)}>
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
              class={`select-none text-[11px] font-medium ${out() ? "text-bubble-user-ink" : "text-ink"}`}
            >
              Đã ghim
            </Text>
          </If>
          <Text class={`select-none text-[11px] tabular-nums ${out() ? "text-bubble-user-ink/75" : "text-ink-secondary"}`}>
            {footerTime()}
          </Text>
          {/* Outbound delivery status next to the time: sending / sent / delivered / failed */}
          <If when={statusKind() === "sending"}>
            <View testID={`msg-status-${r().id}`} accessibilityLabel="Đang gửi" tooltip={<Tooltip text="Đang gửi" placement="top" />} class="select-none flex-row items-center gap-1">
              <Icon name="clock" size={11} class="tint-bubble-user-ink/75" />
              <Text class="select-none text-[11px] text-bubble-user-ink/75">Đang gửi…</Text>
            </View>
          </If>
          <If when={statusKind() === "sent"}>
            <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã gửi" tooltip={<Tooltip text="Đã gửi" placement="top" />} class="select-none flex-row items-center">
              <Icon name="check" size={13} class="tint-bubble-user-ink/75" />
            </View>
          </If>
          <If when={statusKind() === "delivered"}>
            <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã nhận" tooltip={<Tooltip text="Đã nhận" placement="top" />} class="select-none flex-row items-center">
              <Icon name="check-check" size={14} class="tint-bubble-user-ink/75" />
            </View>
          </If>
          <If when={statusKind() === "read"}>
            <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã xem" tooltip={<Tooltip text="Đã xem" placement="top" />} class="select-none flex-row items-center">
              <Icon name="check-check" size={14} class="tint-tick-read" />
            </View>
          </If>
          <If when={statusKind() === "failed"}>
            <View
              testID={`msg-status-${r().id}`}
              accessibilityLabel={`Gửi lỗi${localizeSendError(r().errorMessage) ? `: ${localizeSendError(r().errorMessage)}` : ""}`}
              tooltip={<Tooltip text={localizeSendError(r().errorMessage) ?? "Gửi lỗi"} placement="top" />}
              class="select-none flex-row items-center gap-1"
            >
              <Icon name="circle-alert" size={12} class="tint-danger" />
              <Text class="select-none text-[11px] font-medium text-danger">Gửi lỗi</Text>
              <If when={props.onRetryMessage !== undefined}>
                <Base
                  testID={`msg-status-retry-${r().id}`}
                  accessibilityLabel="Thử lại"
                  onPress={() => props.onRetryMessage?.(r())}
                  class={`rounded-[6px] px-1.5 py-0.5 cursor-pointer ${PRESS} ${FOCUS}`}
                >
                  <Text class="select-none text-[11px] font-medium text-danger underline">Thử lại</Text>
                </Base>
              </If>
            </View>
          </If>
        </View>
      </View>

      {/* Compact Lucide IconButton actions pill: hidden by default, revealed on hover/focus-within or active popover */}
      <If when={!recalled()}>
        <View
          testID={`msg-actions-${r().id}`}
          style={reactOpen() ? { backdropFilter: BLUR_BAR } : undefined}
          class={`select-none shrink-0 flex-row items-center gap-0.5 rounded-[8px] border border-edge ${reactOpen() ? GLASS_SURFACE : "bg-menu"} px-0.5 py-0.5 shadow-sm transition-opacity duration-150 ease-out absolute top-0.5 xl:static ${out() ? "left-0" : "right-0"} ${
            reactOpen()
              ? "opacity-100 pointer-events-auto"
              : "opacity-0 pointer-events-none group-hover/msg:opacity-100 group-hover/msg:pointer-events-auto group-focus-within/msg:opacity-100 group-focus-within/msg:pointer-events-auto"
          }`}
        >
          <IconButton
            testID={`msg-reply-${r().id}`}
            icon="reply"
            label="Trả lời"
            tooltip="Trả lời"
            iconSize={13}
            class="h-6 w-6 rounded-[6px]"
            onPress={() => props.onReply(r())}
          />
          <If when={canReact()}>
          <Popover
            open={reactOpen() && !recalled()}
            placement="top"
            align={out() ? "end" : "start"}
            offset={6}
            margin={8}
            closeOnEscape
            closeOnPressOutside
            popupClass={reduceMotion() ? undefined : POPUP_MOTION}
            popupStyle={{ backdropFilter: BLUR_FLOAT }}
            popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
            popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
            onOpenChange={(e) => setReactOpen(e.open)}
            trigger={
              <IconButton
                testID={`msg-react-${r().id}`}
                icon="smile-plus"
                label="Thả cảm xúc"
                tooltip="Thả cảm xúc"
                iconSize={13}
                class={`h-6 w-6 rounded-[6px] ${reactOpen() ? "bg-ink/10" : ""}`}
                iconClass={reactOpen() ? "tint-ink" : "tint-ink-secondary"}
                onPress={() => {}}
              />
            }
          >
            <View
              testID={`msg-reaction-picker-${r().id}`}
              class={`select-none flex-row items-center gap-0.5 rounded-full border border-edge ${GLASS_SURFACE} px-1.5 py-0.5 shadow-md`}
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
                      setReactOpen(false);
                      props.onToggleReaction(r(), opt().code, !existing);
                    }}
                    class={`h-7 w-7 items-center justify-center rounded-full cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS}`}
                  >
                    <Text class="select-none text-[14px]">{opt().emoji}</Text>
                  </Base>
                )}
              </Each>
            </View>
          </Popover>
          </If>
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

      {/* Reaction summary pills */}
      <If when={!recalled() && reactions().length > 0}>
        <View
          testID={`msg-reactions-${r().id}`}
          class={`select-none mt-1 flex-row flex-wrap items-center gap-1 ${out() ? "justify-end" : "justify-start"}`}
        >
          <Each of={reactions()} key={(g, idx) => `${g.reactionIcon}-${idx}`}>
            {(g, idx) => (
              <Base
                testID={`msg-reaction-${r().id}-${idx()}`}
                accessibilityLabel={`Cảm xúc ${normalizeReactionEmoji(g().reactionIcon)} (${g().count})`}
                onPress={() => {
                  // RS #432 R3: pills of a channel that cannot react (Messenger, Email...) stay read-only.
                  if (canReact()) props.onToggleReaction(r(), reactionIconToCode(g().reactionIcon), !g().includesMe);
                  else props.onReactionActorsKeyChange?.(actorsOpen() ? null : actorsKey());
                }}
                class={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 cursor-pointer disabled:cursor-default ${FOCUS} ${g().includesMe ? "border-accent bg-accent/15" : "border-edge bg-card hover:bg-ink/6"}`}
              >
                <Text class="select-none text-xs">{normalizeReactionEmoji(g().reactionIcon)}</Text>
                <Text class={`select-none text-[11px] font-medium tabular-nums ${g().includesMe ? "text-accent-text" : "text-ink-secondary"}`}>
                  {String(g().count)}
                </Text>
              </Base>
            )}
          </Each>
          <Popover
            open={actorsOpen()}
            placement="top"
            align={out() ? "end" : "start"}
            offset={6}
            margin={8}
            closeOnEscape
            closeOnPressOutside
            popupClass={reduceMotion() ? undefined : POPUP_MOTION}
            popupStyle={{ backdropFilter: BLUR_FLOAT }}
            popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
            popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
            onOpenChange={(e) => props.onReactionActorsKeyChange?.(e.open ? actorsKey() : null)}
            trigger={
              <IconButton
                testID={`msg-reaction-actors-btn-${r().id}`}
                icon="users"
                label="Xem ai đã thả cảm xúc"
                tooltip="Ai đã thả cảm xúc"
                iconSize={12}
                class={`h-5 w-5 rounded-full ${actorsOpen() ? "bg-ink/10" : ""}`}
                iconClass="tint-ink-secondary"
                onPress={() => {}}
              />
            }
          >
            <View
              testID={`msg-reaction-actors-${r().id}`}
              class={`select-none max-h-[260px] min-w-[200px] gap-2 rounded-[10px] border border-edge ${GLASS_SURFACE} p-2 shadow-md`}
            >
              <Each of={reactions()} key={(g, idx) => `actors-${g.reactionIcon}-${idx}`}>
                {(g) => (
                  <View class="gap-1">
                    <Text class="select-none text-[11px] font-medium text-ink-secondary">
                      {`${normalizeReactionEmoji(g().reactionIcon)} ${g().count}`}
                    </Text>
                    <Each of={g().actors ?? []} key={(a, i) => `${a.externalId}-${i}`}>
                      {(a) => (
                        <View class="flex-row items-center gap-2">
                          <AvatarCircle size={20} name={a().displayName ?? a().externalId} url={a().avatarUrl} seed={a().externalId} />
                          <Text class="select-none truncate text-xs text-ink">{a().displayName ?? a().externalId}</Text>
                        </View>
                      )}
                    </Each>
                    <If when={(g().actors ?? []).length === 0}>
                      <Text class="select-none text-[11px] text-ink-tertiary">{g().includesMe ? "Bạn" : "Chưa có thông tin"}</Text>
                    </If>
                  </View>
                )}
              </Each>
            </View>
          </Popover>
        </View>
      </If>
      </View>
     </View>
     </If>
    </View>
  );
}
