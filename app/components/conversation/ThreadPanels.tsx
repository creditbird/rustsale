import { effect, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { Badge, BLUR_BAR, BLUR_FLOAT, Chip, FOCUS, Icon, IconButton, Input, POPUP_FROM, POPUP_MOTION, PRESS } from "../../ui";
import { bodyOf, hhmm, type TimelineMessage } from "../../stores/format";
import {
  evaluateFacebookWindow,
  formatRemainingHm,
  type PinnedMessage,
} from "../../stores/conversationAdv";
import { formatEmoticons } from "../../stores/emoticons";

// ---- 1. Pinned Message Banner ----

export interface PinnedMessageBannerProps {
  pins: () => PinnedMessage[];
  activeIndex: () => number;
  onCycle: () => void;
  onJump: (messageId: number) => void;
  onUnpin: (messageId: number) => void;
}

export function PinnedMessageBanner(props: PinnedMessageBannerProps) {
  const expanded = signal(false);

  const activePin = (): PinnedMessage | null => {
    const list = props.pins();
    if (list.length === 0) return null;
    const idx = props.activeIndex() % list.length;
    return list[idx] ?? list[0] ?? null;
  };

  effect(() => {
    if (props.pins().length === 0 && expanded()) {
      expanded.set(false);
    }
  });

  return (
    <If when={activePin() !== null}>
      <View testID="pinned-message-banner" class="border-b-[0.5px] border-edge" style={{ backdropFilter: BLUR_BAR }}>
        <View class="flex-row items-center justify-between gap-2 bg-inset/94 px-4 py-2">
          <Popover
            open={expanded()}
            placement="bottom"
            align="start"
            offset={6}
            margin={8}
            closeOnEscape
            closeOnPressOutside
            popupClass={reduceMotion() ? undefined : POPUP_MOTION}
            popupStyle={{ backdropFilter: BLUR_FLOAT }}
            popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
            popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
            onOpenChange={(e) => {
              // Bấm nút toggle đã được `onPress` của chính nó xử lý; popover chỉ lo Esc/bấm ra ngoài.
              if (!e.open && e.reason !== "triggerPress") expanded.set(false);
            }}
            trigger={
            <Base
              testID="pinned-message-toggle"
              accessibilityLabel={
                expanded() ? "Thu gọn danh sách tin đã ghim" : "Mở danh sách tin đã ghim"
              }
              onPress={() => expanded.set(!expanded())}
              class={`min-w-0 flex-1 flex-row items-center gap-2.5 rounded-[6px] px-1.5 py-0.5 cursor-pointer transition-colors duration-150 ${PRESS} ${FOCUS}`}
            >
              <Icon name="pin" size={14} class="shrink-0 tint-accent-text" />
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="select-none text-xs font-medium text-ink tabular-nums">
                  {props.pins().length > 1
                    ? `Tin đã ghim (${(props.activeIndex() % props.pins().length) + 1}/${props.pins().length})`
                    : "Tin đã ghim"}
                </Text>
                <Text testID="pinned-message-text" class="truncate text-xs text-ink-secondary">
                  {`${activePin()?.senderName ? `${activePin()?.senderName}: ` : ""}${activePin()?.messageText ? formatEmoticons(activePin()!.messageText) : "[Tệp đính kèm]"}`}
                </Text>
              </View>
              <Icon
                testID="pinned-message-chevron"
                name="chevron-down"
                size={14}
                class={`shrink-0 tint-ink-secondary transition-transform duration-150 ${expanded() ? "rotate-180" : ""}`}
              />
            </Base>
            }
          >
              <View testID="pinned-message-list" class="w-[440px] max-w-full rounded-[10px] border-[0.5px] border-edge bg-panel/94 px-3 py-2 shadow-lg">
                <Scroll class="max-h-[220px]">
                  <View class="gap-1">
                    <Each of={props.pins()} key={(p) => String(p.messageId)}>
                      {(pin, idx) => (
                        <View class="flex-row items-center gap-1.5 rounded-[8px] px-1 py-0.5 transition-colors duration-150 hover:bg-ink/6">
                          <Base
                            testID={`pinned-item-${pin().messageId}`}
                            accessibilityLabel={`Đi tới tin đã ghim ${idx() + 1}`}
                            onPress={() => {
                              expanded.set(false);
                              props.onJump(pin().messageId);
                            }}
                            class={`min-w-0 flex-1 flex-row items-start gap-2 rounded-[6px] px-1.5 py-1 cursor-pointer transition-colors duration-150 ${PRESS} ${FOCUS}`}
                          >
                            <View class="mt-0.5 h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-accent/15 px-1">
                              <Text class="select-none text-[10px] font-semibold text-accent-text tabular-nums">
                                {String(idx() + 1)}
                              </Text>
                            </View>
                            <View class="min-w-0 flex-1 gap-0.5">
                              <View class="flex-row items-center gap-2">
                                <If when={(pin().senderName ?? "").trim() !== ""}>
                                  <Text class="truncate text-xs font-medium text-ink">
                                    {pin().senderName ?? ""}
                                  </Text>
                                </If>
                                <If when={hhmm(pin().pinnedAt) !== ""}>
                                  <Text class="select-none shrink-0 text-[11px] text-ink-tertiary tabular-nums">
                                    {hhmm(pin().pinnedAt)}
                                  </Text>
                                </If>
                              </View>
                              <Text class="truncate text-xs text-ink-secondary">
                                {pin().messageText ? formatEmoticons(pin().messageText!) : "[Tệp đính kèm]"}
                              </Text>
                            </View>
                          </Base>
                          <View class="shrink-0 flex-row items-center gap-0.5">
                            <IconButton
                              testID={`pinned-item-jump-${pin().messageId}`}
                              icon="eye"
                              label="Xem tin đã ghim"
                              tooltip="Xem tin đã ghim"
                              iconSize={13}
                              class="h-6 w-6 rounded-[6px]"
                              onPress={() => {
                                expanded.set(false);
                                props.onJump(pin().messageId);
                              }}
                            />
                            <IconButton
                              testID={`pinned-item-unpin-${pin().messageId}`}
                              icon="x"
                              label="Bỏ ghim tin nhắn"
                              tooltip="Bỏ ghim tin nhắn"
                              iconSize={13}
                              class="h-6 w-6 rounded-[6px]"
                              onPress={() => props.onUnpin(pin().messageId)}
                            />
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </Scroll>
              </View>
          </Popover>
          <View class="shrink-0 flex-row items-center gap-0.5">
            <If when={props.pins().length > 1}>
              <IconButton
                testID="pin-cycle-btn"
                icon="chevron-right"
                label="Tin ghim tiếp theo"
                tooltip="Tin ghim tiếp theo"
                iconSize={14}
                onPress={props.onCycle}
              />
            </If>
            <IconButton
              testID="pin-jump-btn"
              icon="eye"
              label="Xem tin đã ghim"
              tooltip="Xem tin đã ghim"
              iconSize={14}
              onPress={() => {
                const p = activePin();
                if (p) props.onJump(p.messageId);
              }}
            />
            <IconButton
              testID="pin-unpin-btn"
              icon="x"
              label="Bỏ ghim tin nhắn"
              tooltip="Bỏ ghim tin nhắn"
              iconSize={14}
              onPress={() => {
                const p = activePin();
                if (p) props.onUnpin(p.messageId);
              }}
            />
          </View>
        </View>

      </View>
    </If>
  );
}

// ---- 2. In-Thread Search Bar ----

export interface InThreadSearchBarProps {
  open: () => boolean;
  query: () => string;
  matchCount: () => number;
  currentIndex: () => number;
  activeMatch: () => TimelineMessage | null;
  onQuery: (q: string) => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
}

export function InThreadSearchBar(props: InThreadSearchBarProps) {
  return (
    <If when={props.open()}>
      <View testID="in-thread-search-bar" class="gap-1.5 border-b-[0.5px] border-edge bg-panel px-4 py-2">
        <View class="flex-row items-center gap-1.5">
          <View class="min-w-0 flex-1">
            <Input
              testID="thread-search-input"
              variant="search"
              value={props.query()}
              onValue={props.onQuery}
              onSubmit={props.onNext}
              placeholder="Tìm tin nhắn trong hội thoại…"
              autoFocus
            />
          </View>
          <If when={props.query().trim() !== ""}>
            <Text testID="thread-search-count" class="px-1 text-xs font-medium text-ink-secondary tabular-nums">
              {props.matchCount() > 0 ? `${props.currentIndex() + 1}/${props.matchCount()}` : "0 kết quả"}
            </Text>
          </If>
          <IconButton
            testID="thread-search-prev"
            icon="chevron-up"
            label="Kết quả trước"
            tooltip="Kết quả trước"
            iconSize={15}
            disabled={props.matchCount() === 0}
            onPress={props.onPrev}
          />
          <IconButton
            testID="thread-search-next"
            icon="chevron-down"
            label="Kết quả tiếp theo"
            tooltip="Kết quả tiếp theo"
            iconSize={15}
            disabled={props.matchCount() === 0}
            onPress={props.onNext}
          />
          <IconButton
            testID="thread-search-close"
            icon="x"
            label="Đóng tìm kiếm"
            tooltip="Đóng tìm kiếm"
            iconSize={15}
            onPress={props.onClose}
          />
        </View>
        <If when={props.activeMatch() !== null}>
          <View testID="thread-search-preview" class="flex-row items-center gap-2 rounded-[8px] bg-inset px-3 py-1.5">
            <Text class="text-xs font-medium text-ink tabular-nums">
              {hhmm(props.activeMatch()?.occurredAt ?? "")}
            </Text>
            <Text class="min-w-0 flex-1 truncate text-xs text-ink">
              {props.activeMatch() ? formatEmoticons(bodyOf(props.activeMatch()!)) : ""}
            </Text>
          </View>
        </If>
      </View>
    </If>
  );
}

// ---- 3. Facebook 24h Policy Banner ----

export interface Facebook24hPolicyBannerProps {
  visible: () => boolean;
  lastInboundAt: () => string | null;
  nowMs: () => number;
  selectedTag: () => string | null;
  onSelectTag: (tag: string | null) => void;
}

export function Facebook24hPolicyBanner(props: Facebook24hPolicyBannerProps) {
  const status = () => evaluateFacebookWindow(props.lastInboundAt(), props.nowMs());

  return (
    <If when={props.visible()}>
      <View testID="facebook-policy-banner" class="border-t-[0.5px] border-edge bg-panel px-4 py-2">
        <If when={!status().freeWindow && !status().humanAgentEligible}>
          <View
            testID="facebook-policy-expired"
            class="rounded-[8px] border border-danger/30 bg-danger/10 px-3 py-2"
          >
            <Text class="text-xs font-medium text-danger">
              Đã quá cửa sổ 7 ngày của Facebook Messenger. Không thể gửi tin mới cho đến khi khách nhắn lại.
            </Text>
          </View>
        </If>

        <If when={!status().freeWindow && status().humanAgentEligible}>
          <View
            testID="facebook-policy-outside"
            class="flex-row flex-wrap items-center justify-between gap-2 rounded-[8px] border border-warning/30 bg-warning/10 px-3 py-2"
          >
            <Text class="min-w-0 flex-1 text-xs font-medium text-warning">
              Đã quá 24 giờ kể từ tin cuối của khách. Chọn thẻ HUMAN_AGENT (cửa sổ CSKH 7 ngày) để tiếp tục gửi.
            </Text>
            <Chip
              testID="fb-tag-human-agent"
              label={props.selectedTag() === "HUMAN_AGENT" ? "HUMAN_AGENT ✓" : "Chọn HUMAN_AGENT"}
              selected={props.selectedTag() === "HUMAN_AGENT"}
              onPress={() => props.onSelectTag(props.selectedTag() === "HUMAN_AGENT" ? null : "HUMAN_AGENT")}
            />
          </View>
        </If>

        <If when={status().freeWindow}>
          <View testID="facebook-policy-inside" class="flex-row items-center gap-2 py-0.5">
            <Badge label="Facebook 24h" tone="success" />
            <Text class="text-xs text-ink-secondary tabular-nums">
              {`Cửa sổ miễn phí 24h · còn ${formatRemainingHm(status().remainingMs)}`}
            </Text>
          </View>
        </If>
      </View>
    </If>
  );
}
