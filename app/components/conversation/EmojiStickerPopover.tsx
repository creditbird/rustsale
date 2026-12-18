import { cleanup, effect, Image, reduceMotion, Scroll, signal, Text, View, type JSX } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { ConversationNetwork } from "../../stores/coreBridge";
import { BLUR_FLOAT, Chip, FOCUS, GLASS_SURFACE, IconButton, Input, POPUP_FROM, POPUP_MOTION, PRESS } from "../../ui";
import { normalizeChannelKey, safeMediaUrl, type ZaloStickerRef } from "../../stores/conversationAdv";

interface EmojiGroup {
  id: string;
  label: string;
  items: string[];
}

const EMOJI_GROUPS: EmojiGroup[] = [
  {
    id: "smileys",
    label: "Mặt cười",
    items: ["😀", "😄", "😁", "😂", "🤣", "😊", "😍", "🥰", "😘", "😎", "🤔", "😮", "😢", "😭", "😡", "🥳"],
  },
  {
    id: "gestures",
    label: "Cử chỉ",
    items: ["👍", "👎", "👌", "✌️", "👏", "🙏", "💪", "👋", "🤝", "🫶", "🙌", "✍️"],
  },
  {
    id: "hearts",
    label: "Trái tim",
    items: ["❤️", "🧡", "💛", "💚", "💙", "💜", "💕", "💖", "✨", "🔥", "🎉", "🎁"],
  },
  {
    id: "work",
    label: "Công việc",
    items: ["✅", "❌", "⚠️", "📌", "📞", "📅", "💡", "📄", "📦", "🚚", "💰", "💯"],
  },
];

export interface EmojiStickerPopoverProps {
  open: () => boolean;
  conversationId: () => number | null;
  channel: () => string;
  sending: () => boolean;
  onInsertEmoji: (emoji: string) => void;
  onSendSticker: (sticker: ZaloStickerRef) => Promise<void> | void;
  onClose: () => void;
  /** Optional trigger element anchored by native NSH `<Popover>` (click-outside & Escape auto-close). */
  trigger?: JSX.Element;
  /** Controlled open/close callback from native `<Popover>` (`triggerPress`, `pressOutside`, `cancel`). */
  onOpenChange?: (open: boolean) => void;
}

/**
 * Two-tab popover above the composer:
 *  - Emoji: curated Vietnamese-friendly categories that append straight into draft.
 *  - Sticker Zalo: searches via ConversationNetwork.searchStickers and sends sticker batches.
 */
export function EmojiStickerPopover(props: EmojiStickerPopoverProps) {
  const activeTab = signal<"emoji" | "sticker">("emoji");
  const emojiGroupId = signal("smileys");
  const stickerQuery = signal("");
  const stickers = signal<ZaloStickerRef[]>([]);
  const stickerLoading = signal(false);
  const stickerError = signal<string | null>(null);

  let searchSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const isZalo = () => normalizeChannelKey(props.channel()) === "zalo";
  const activeEmojis = () =>
    EMOJI_GROUPS.find((g) => g.id === emojiGroupId())?.items ?? EMOJI_GROUPS[0].items;

  const runStickerSearch = async (query: string) => {
    const convId = props.conversationId();
    if (!convId || !isZalo()) {
      stickers.set([]);
      return;
    }
    searchSeq += 1;
    const mine = searchSeq;
    stickerLoading.set(true);
    stickerError.set(null);
    try {
      const res = (await ConversationNetwork.searchStickers(convId, query.trim(), 24)) as ZaloStickerRef[];
      if (mine !== searchSeq) return;
      stickers.set(Array.isArray(res) ? res.filter((s) => safeMediaUrl(s.url) !== null) : []);
    } catch (e) {
      if (mine !== searchSeq) return;
      stickerError.set(e instanceof Error ? e.message : "Chưa tải được sticker Zalo.");
    } finally {
      if (mine === searchSeq) stickerLoading.set(false);
    }
  };

  effect(() => {
    const open = props.open();
    const tab = activeTab();
    const convId = props.conversationId();
    if (open && tab === "sticker" && convId && isZalo()) {
      void runStickerSearch(stickerQuery());
    }
  });

  const handleStickerQuery = (val: string) => {
    stickerQuery.set(val);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void runStickerSearch(val);
    }, 250);
  };

  cleanup(() => {
    if (timer !== null) clearTimeout(timer);
  });

  const renderPanel = (anchored: boolean) => (
    <View
      testID="emoji-sticker-popover"
      class={`${anchored ? "w-[360px] max-w-[420px]" : "mx-4 mb-1"} gap-2 rounded-[14px] border border-edge ${anchored ? GLASS_SURFACE : "bg-menu"} p-3 shadow-lg`}
    >
      {/* Header tabs + close */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Chip
            testID="picker-tab-emoji"
            label="Emoji"
            selected={activeTab() === "emoji"}
            onPress={() => activeTab.set("emoji")}
          />
          <Chip
            testID="picker-tab-sticker"
            label="Sticker Zalo"
            selected={activeTab() === "sticker"}
            onPress={() => activeTab.set("sticker")}
          />
        </View>
        <IconButton
          testID="emoji-picker-close"
          icon="x"
          label="Đóng"
          tooltip="Đóng"
          iconSize={14}
          onPress={props.onClose}
        />
      </View>

      {/* Tab 1: Emoji */}
      <If when={activeTab() === "emoji"}>
        <View class="gap-2">
          <View class="flex-row flex-wrap gap-1">
            <Each of={EMOJI_GROUPS} key={(g) => g.id}>
              {(g) => (
                <Chip
                  testID={`emoji-group-${g().id}`}
                  label={g().label}
                  selected={emojiGroupId() === g().id}
                  onPress={() => emojiGroupId.set(g().id)}
                />
              )}
            </Each>
          </View>
          <View class="flex-row flex-wrap gap-1">
            <Each of={activeEmojis()} key={(e) => e}>
              {(em, idx) => (
                <Base
                  testID={`emoji-item-${idx()}`}
                  accessibilityLabel={`Chèn ${em()}`}
                  onPress={() => props.onInsertEmoji(em())}
                  class={`h-8 w-8 items-center justify-center rounded-[8px] cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS}`}
                >
                  <Text class="text-[16px]">{em()}</Text>
                </Base>
              )}
            </Each>
          </View>
        </View>
      </If>

      {/* Tab 2: Sticker Zalo */}
      <If when={activeTab() === "sticker"}>
        <View class="gap-2">
          <If when={!isZalo()}>
            <Text testID="sticker-non-zalo" class="py-4 text-center text-xs text-ink-secondary">
              Sticker Zalo chỉ hỗ trợ cho hội thoại trên kênh Zalo.
            </Text>
          </If>

          <If when={isZalo()}>
            <Input
              testID="sticker-search-input"
              variant="search"
              value={stickerQuery()}
              onValue={handleStickerQuery}
              onSubmit={() => { void runStickerSearch(stickerQuery()); }}
              placeholder="Tìm sticker Zalo (vd: hello, cảm ơn, ok)…"
            />

            <If when={stickerLoading()}>
              <Text testID="sticker-loading" class="py-4 text-center text-xs text-ink-secondary">
                Đang tìm sticker…
              </Text>
            </If>

            <If when={!stickerLoading() && stickerError() !== null}>
              <Text testID="sticker-error" class="py-3 text-center text-xs text-danger">
                {stickerError() ?? ""}
              </Text>
            </If>

            <If when={!stickerLoading() && stickerError() === null && stickers().length === 0}>
              <Text testID="sticker-empty" class="py-4 text-center text-xs text-ink-secondary">
                Không tìm thấy sticker phù hợp.
              </Text>
            </If>

            <If when={!stickerLoading() && stickers().length > 0}>
              <Scroll class="max-h-[176px]">
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={stickers()} key={(s) => String(s.stickerId)}>
                    {(s) => (
                      <Base
                        testID={`sticker-item-${s().stickerId}`}
                        accessibilityLabel={`Gửi sticker ${s().stickerId}`}
                        disabled={props.sending()}
                        onPress={() => { void props.onSendSticker(s()); }}
                        class={`h-16 w-16 items-center justify-center rounded-[10px] cursor-pointer disabled:cursor-default disabled:opacity-40 ${PRESS} ${FOCUS}`}
                      >
                        <Image
                          src={s().url}
                          style={{ width: 52, height: 52, objectFit: "contain" }}
                          class="rounded-[6px]"
                        />
                      </Base>
                    )}
                  </Each>
                </View>
              </Scroll>
            </If>
          </If>
        </View>
      </If>
    </View>
  );

  if (props.trigger) {
    return (
      <Popover
        open={props.open()}
        placement="top"
        align="start"
        offset={8}
        margin={12}
        closeOnEscape
        closeOnPressOutside
        popupClass={reduceMotion() ? undefined : POPUP_MOTION}
        popupStyle={{ backdropFilter: BLUR_FLOAT }}
        popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
        popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
        onOpenChange={(e) => {
          if (props.onOpenChange) props.onOpenChange(e.open);
          else if (!e.open) props.onClose();
        }}
        trigger={props.trigger}
      >
        {renderPanel(true)}
      </Popover>
    );
  }

  return (
    <If when={props.open()}>
      {renderPanel(false)}
    </If>
  );
}
