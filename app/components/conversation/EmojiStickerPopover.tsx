import { batch, cleanup, effect, Image, reduceMotion, Scroll, signal, Text, untracked, View, type JSX } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { failure } from "../../stores/core";
import { ConversationNetwork } from "../../stores/coreBridge";
import { BLUR_FLOAT, Button, Chip, FOCUS, GLASS_SURFACE, IconButton, Input, POPUP_FROM, POPUP_MOTION, PRESS } from "../../ui";
import { normalizeChannelKey, resolveStickerUrl, type ZaloStickerRef } from "../../stores/conversationAdv";

interface EmojiGroup {
  id: string;
  label: string;
  items: string[];
}

export interface StickerCategory {
  id: string;
  label: string;
  keyword: string;
}

export const DEFAULT_STICKER_KEYWORD = "hello";

export const STICKER_CATEGORIES: readonly StickerCategory[] = [
  { id: "popular", label: "Phổ biến", keyword: "hello" },
  { id: "greet", label: "Chào", keyword: "chào" },
  { id: "thanks", label: "Cảm ơn", keyword: "cảm ơn" },
  { id: "ok", label: "OK", keyword: "ok" },
  { id: "happy", label: "Vui", keyword: "haha" },
  { id: "love", label: "Yêu", keyword: "yêu" },
];

const MAX_HYDRATE_BATCH = 12;
const HYDRATE_CONCURRENCY = 4;
const MAX_STICKER_DETAIL_CACHE = 200;

interface CachedStickerDetail {
  url: string;
  cateId: number;
  stickerType: number;
}

const stickerDetailCache = new Map<number, CachedStickerDetail>();

/** Tests only: clears the in-session `stickerDetail` URL hydration cache. */
export function clearStickerDetailCacheForTests(): void {
  stickerDetailCache.clear();
}

function setCachedStickerDetail(stickerId: number, detail: CachedStickerDetail): void {
  if (stickerDetailCache.has(stickerId)) stickerDetailCache.delete(stickerId);
  stickerDetailCache.set(stickerId, detail);
  if (stickerDetailCache.size > MAX_STICKER_DETAIL_CACHE) {
    const oldest = stickerDetailCache.keys().next().value;
    if (oldest !== undefined) stickerDetailCache.delete(oldest);
  }
}

function positiveInt(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : 0;
  }
  return 0;
}

function normalizeStickerCandidate(raw: unknown): ZaloStickerRef | null {
  if (raw === null || raw === undefined || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const stickerId = positiveInt(r.stickerId ?? r.sticker_id ?? r.id);
  if (stickerId <= 0) return null;
  const cateId = positiveInt(r.cateId ?? r.catId ?? r.cate_id);
  const stickerType = positiveInt(r.stickerType ?? r.type) || 1;
  const url = resolveStickerUrl(r) ?? "";
  return { stickerId, cateId, stickerType, url };
}

const STICKER_ERROR_SAYS: Partial<Record<string, string>> = {
  invalid_request: "Từ khoá tìm sticker chưa hợp lệ. Hãy chọn danh mục gợi ý hoặc nhập từ khoá khác.",
  unavailable: "Chưa kết nối được dịch vụ sticker Zalo. Kiểm tra kết nối rồi thử lại.",
  provider_failure: "Zalo tạm thời chưa phản hồi danh sách sticker. Thử lại sau ít giây.",
  internal: "Chưa tải được sticker Zalo. Vui lòng thử lại.",
};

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
 *  - Sticker Zalo: quick category chips + keyword search via `ConversationNetwork.searchStickers`
 *    (never sends empty `""`), hydrates missing URLs via `ConversationNetwork.stickerDetail`, and sends sticker batches.
 */
export function EmojiStickerPopover(props: EmojiStickerPopoverProps) {
  const activeTab = signal<"emoji" | "sticker">("emoji");
  const emojiGroupId = signal("smileys");
  const stickerCategoryId = signal(STICKER_CATEGORIES[0].id);
  const stickerQuery = signal("");
  const stickers = signal<ZaloStickerRef[]>([]);
  const stickerLoading = signal(false);
  const stickerError = signal<string | null>(null);

  let searchSeq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const isZalo = () => normalizeChannelKey(props.channel()) === "zalo";
  const activeEmojis = () =>
    EMOJI_GROUPS.find((g) => g.id === emojiGroupId())?.items ?? EMOJI_GROUPS[0].items;
  const activeCategoryKeyword = () =>
    STICKER_CATEGORIES.find((c) => c.id === stickerCategoryId())?.keyword ?? DEFAULT_STICKER_KEYWORD;

  const resolveEffectiveQuery = (rawQuery: string): string => {
    const trimmed = rawQuery.trim();
    return trimmed.length > 0 ? trimmed : untracked(activeCategoryKeyword);
  };

  const hydrateMissingUrls = async (
    convId: number,
    candidates: ZaloStickerRef[],
    mine: number,
  ): Promise<ZaloStickerRef[]> => {
    const resolved: ZaloStickerRef[] = [];
    const pending: ZaloStickerRef[] = [];

    for (const item of candidates) {
      if (item.url !== "") {
        setCachedStickerDetail(item.stickerId, {
          url: item.url,
          cateId: item.cateId,
          stickerType: item.stickerType,
        });
        resolved.push(item);
        continue;
      }
      const cached = stickerDetailCache.get(item.stickerId);
      if (cached) {
        resolved.push({
          stickerId: item.stickerId,
          cateId: item.cateId > 0 ? item.cateId : cached.cateId,
          stickerType: item.stickerType > 0 ? item.stickerType : cached.stickerType,
          url: cached.url,
        });
        continue;
      }
      if (pending.length < MAX_HYDRATE_BATCH) pending.push(item);
    }

    if (pending.length === 0) return resolved;

    const hydrated: Array<ZaloStickerRef | null> = new Array(pending.length).fill(null);
    let nextIdx = 0;
    let firstErr: unknown = null;

    const worker = async () => {
      while (nextIdx < pending.length) {
        if (mine !== searchSeq) return;
        const idx = nextIdx;
        nextIdx += 1;
        const item = pending[idx]!;
        try {
          const detail = await ConversationNetwork.stickerDetail(convId, item.stickerId);
          if (mine !== searchSeq) return;
          const url = resolveStickerUrl(detail);
          if (!url) continue;
          const d = (detail ?? {}) as Record<string, unknown>;
          const cateId = item.cateId > 0 ? item.cateId : positiveInt(d.cateId ?? d.catId ?? d.cate_id);
          const stickerType = positiveInt(d.stickerType ?? d.type) || item.stickerType || 1;
          setCachedStickerDetail(item.stickerId, { url, cateId, stickerType });
          hydrated[idx] = { stickerId: item.stickerId, cateId, stickerType, url };
        } catch (err) {
          if (firstErr === null) firstErr = err;
          // Individual sticker detail failure shouldn't break the rest of the batch.
        }
      }
    };

    const workers = Math.min(HYDRATE_CONCURRENCY, pending.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    if (mine !== searchSeq) return [];

    for (const item of hydrated) {
      if (item !== null) resolved.push(item);
    }
    if (candidates.length > 0 && resolved.length === 0 && firstErr !== null) {
      throw firstErr;
    }
    return resolved;
  };

  const runStickerSearch = async (rawQuery: string) => {
    const convId = untracked(props.conversationId);
    if (!convId || !untracked(isZalo)) {
      stickers.set([]);
      return;
    }
    const effectiveQuery = resolveEffectiveQuery(rawQuery);
    searchSeq += 1;
    const mine = searchSeq;
    stickerLoading.set(true);
    stickerError.set(null);
    try {
      const res = await ConversationNetwork.searchStickers(convId, effectiveQuery, 24);
      if (mine !== searchSeq) return;
      const seen = new Set<number>();
      const candidates: ZaloStickerRef[] = [];
      if (Array.isArray(res)) {
        for (const raw of res) {
          const norm = normalizeStickerCandidate(raw);
          if (!norm || seen.has(norm.stickerId)) continue;
          seen.add(norm.stickerId);
          candidates.push(norm);
        }
      }
      const hydrated = await hydrateMissingUrls(convId, candidates, mine);
      if (mine !== searchSeq) return;
      stickers.set(hydrated);
    } catch (e) {
      if (mine !== searchSeq) return;
      stickers.set([]);
      stickerError.set(failure(e, STICKER_ERROR_SAYS).message);
    } finally {
      if (mine === searchSeq) stickerLoading.set(false);
    }
  };

  effect(() => {
    const open = props.open();
    const tab = activeTab();
    const convId = props.conversationId();
    const zalo = isZalo();
    if (!open || tab !== "sticker" || !convId || !zalo) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      searchSeq += 1;
      stickerLoading.set(false);
      if (!convId || !zalo) {
        stickers.set([]);
        stickerError.set(null);
      }
      return;
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    const q = untracked(stickerQuery);
    void untracked(() => runStickerSearch(q));
  });

  const handleStickerQuery = (val: string) => {
    stickerQuery.set(val);
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!untracked(props.open) || untracked(activeTab) !== "sticker") return;
      void runStickerSearch(val);
    }, 250);
  };

  const handleSelectStickerCategory = (cat: StickerCategory) => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    batch(() => {
      stickerCategoryId.set(cat.id);
      stickerQuery.set("");
    });
    void runStickerSearch(cat.keyword);
  };

  cleanup(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    searchSeq += 1;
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
              onSubmit={() => {
                if (timer !== null) {
                  clearTimeout(timer);
                  timer = null;
                }
                void runStickerSearch(stickerQuery());
              }}
              placeholder="Tìm sticker Zalo (vd: hello, cảm ơn, ok)…"
            />

            <View class="flex-row flex-wrap gap-1">
              <Each of={STICKER_CATEGORIES} key={(c) => c.id}>
                {(cat) => (
                  <Chip
                    testID={`sticker-cat-${cat().id}`}
                    label={cat().label}
                    selected={stickerQuery().trim() === "" && stickerCategoryId() === cat().id}
                    onPress={() => handleSelectStickerCategory(cat())}
                  />
                )}
              </Each>
            </View>

            <If when={stickerLoading()}>
              <Text testID="sticker-loading" class="py-4 text-center text-xs text-ink-secondary">
                Đang tìm sticker…
              </Text>
            </If>

            <If when={!stickerLoading() && stickerError() !== null}>
              <View class="items-center gap-2 py-3">
                <Text testID="sticker-error" class="text-center text-xs text-danger">
                  {stickerError() ?? ""}
                </Text>
                <Button
                  testID="sticker-retry-btn"
                  variant="secondary"
                  size="sm"
                  icon="refresh-cw"
                  label="Thử lại"
                  onPress={() => {
                    if (timer !== null) {
                      clearTimeout(timer);
                      timer = null;
                    }
                    void runStickerSearch(untracked(stickerQuery));
                  }}
                />
              </View>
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
