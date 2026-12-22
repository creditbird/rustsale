import { effect, Image, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { FOCUS, Icon } from "../../ui";
import type { ConversationAttachment } from "../../stores/format";
import { formatBytes, safeMediaUrl } from "../../stores/conversationAdv";
import { formatDuration, videoBubbleBox, videoMetaOf } from "../../stores/videoAttachment";

const failedVideoPosterUrls = signal<ReadonlySet<string>>(new Set());

function markVideoPosterFailed(url: string): void {
  if (url === "" || failedVideoPosterUrls().has(url)) return;
  const next = new Set(failedVideoPosterUrls());
  next.add(url);
  failedVideoPosterUrls.set(next);
}

/** Tests only: forgets failed video poster URLs. */
export function resetFailedVideoPosters(): void {
  failedVideoPosterUrls.set(new Set());
}

export interface VideoBubbleProps {
  att: () => ConversationAttachment;
  /** The message `content` (parsed `content_json`): the duration/size/dimensions fallback when the attachment row has none. */
  content: () => Record<string, unknown> | null | undefined;
  out: () => boolean;
  /** RS #543: resolved thumbnails (e.g. Telegram `variant: "thumb"` `file://` URL) when `att.thumbnailUrl` is empty. */
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  thumbFailedIds?: () => Set<number>;
  ensureAttachmentThumb?: (attachmentId: number, localPath?: string | null) => void;
  /** RS #543: true for Telegram videos so an empty `thumbnailUrl` lazily requests `variant: "thumb"`. */
  isTelegram?: () => boolean;
  onOpen: (att: ConversationAttachment) => void;
}

/**
 * RS #526 / #543: a video message in the timeline, the same for Zalo, WhatsApp, Messenger and Telegram: a
 * fixed-size preview (its own thumbnail when the channel sent one, or Telegram's `variant: "thumb"` when fetched,
 * else a quiet placeholder), a round play button, the duration and the size. A press opens the in-app viewer.
 * The box is fixed from the video's own aspect ratio, so the row height never changes while the thumbnail loads;
 * no per-row signals are created inside virtualized `<List>` cells.
 */
export function VideoBubble(props: VideoBubbleProps) {
  let requestedThumbAttId: number | null = null;
  const meta = () => videoMetaOf(props.att(), props.content());
  const box = () => videoBubbleBox(meta());
  const directThumb = () => {
    const a = props.att();
    const thumb = safeMediaUrl(a.thumbnailUrl);
    // A `thumbnailUrl` equal to the video URL is not a preview: never hand a video to `<Image>`.
    if (thumb === null || thumb === (a.remoteUrl ?? "").trim()) return null;
    return thumb;
  };
  const resolvedThumb = () => {
    const url = props.resolvedThumbs?.()[props.att().id]?.dataUrl ?? null;
    return typeof url === "string" && url !== "" ? url : null;
  };

  effect(() => {
    const a = props.att();
    if (a.id <= 0 || props.ensureAttachmentThumb === undefined) return;
    if (directThumb() !== null) return;
    if (!props.isTelegram?.()) return;
    if (resolvedThumb() !== null) return;
    if (props.thumbFailedIds?.().has(a.id)) return;
    if (requestedThumbAttId === a.id) return;
    requestedThumbAttId = a.id;
    props.ensureAttachmentThumb(a.id, a.localPath ?? null);
  });

  const poster = () => {
    const candidate = directThumb() ?? resolvedThumb();
    if (candidate === null || failedVideoPosterUrls().has(candidate)) return null;
    return candidate;
  };
  const duration = () => formatDuration(meta().durationSeconds);
  const size = () => {
    const bytes = meta().sizeBytes;
    return typeof bytes === "number" && bytes > 0 ? formatBytes(bytes) : "";
  };
  const label = () => {
    const parts = ["Phát video"];
    if (duration() !== "") parts.push(duration());
    if (size() !== "") parts.push(size());
    return parts.join(", ");
  };

  return (
    <View class="relative mt-1">
      <Base
        testID={`msg-video-${props.att().id}`}
        accessibilityLabel={label()}
        onPress={() => props.onOpen(props.att())}
        style={{ width: box().width, height: box().height }}
        class={`relative overflow-hidden rounded-[12px] cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:brightness-105 active:brightness-95 motion-reduce:transition-none ${props.out() ? "bg-bubble-user-ink/10" : "bg-inset"} ${FOCUS}`}
      >
        <If when={poster() !== null}>
          <Image
            testID={`msg-video-poster-${props.att().id}`}
            src={poster() ?? ""}
            style={{ width: box().width, height: box().height, objectFit: "cover" }}
            class="rounded-[12px]"
            onError={() => markVideoPosterFailed(poster() ?? "")}
          />
        </If>
        <If when={poster() === null}>
          <View
            testID={`msg-video-placeholder-${props.att().id}`}
            style={{ width: box().width, height: box().height }}
            class="items-center justify-center"
          >
            <Icon name="video" size={28} class={props.out() ? "tint-bubble-user-ink/60" : "tint-ink-tertiary"} />
          </View>
        </If>

        {/* Play button: dark glass disc, readable over any thumbnail in both themes. */}
        <View class="absolute inset-0 items-center justify-center">
          <View
            testID={`msg-video-play-${props.att().id}`}
            class="h-12 w-12 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass"
          >
            <Icon name="play" size={22} class="tint-lightbox-ink" />
          </View>
        </View>

        <If when={duration() !== ""}>
          <View class="absolute bottom-2 left-2 rounded-full bg-lightbox-glass px-2 py-0.5">
            <Text testID={`msg-video-duration-${props.att().id}`} class="select-none text-[11px] font-medium text-lightbox-ink tabular-nums">
              {duration()}
            </Text>
          </View>
        </If>
        <If when={size() !== ""}>
          <View class="absolute bottom-2 right-2 rounded-full bg-lightbox-glass px-2 py-0.5">
            <Text testID={`msg-video-size-${props.att().id}`} class="select-none text-[11px] text-lightbox-ink-muted tabular-nums">
              {size()}
            </Text>
          </View>
        </If>
      </Base>
    </View>
  );
}
