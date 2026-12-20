import { reduceMotion, Scroll, Text, View } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { BLUR_FLOAT, FOCUS, Icon, POPUP, POPUP_FROM, POPUP_ITEM, POPUP_MOTION, PRESS_SCALE, Tooltip } from "../../ui";
import { channelSpec } from "../../stores/channelRegistry";
import { countBadge, OVERFLOW_TABS, rowTabs, type InboxChannel, type InboxTab } from "../../stores/inboxFilter";

/**
 * RS #488: the compact filter area of the inbox.
 *  - `InboxStatusTabs`: ONE horizontally scrollable row (Tất cả · Chưa đọc (n) · Chờ trả lời (n) · Nhóm) + a `⋯` popover
 *    for Khách / Người lạ (the chosen one joins the row for as long as it is chosen).
 *  - `InboxChannelFilter`: ONE icon button beside the search box; its popover lists Mọi kênh + the channels (icon,
 *    unread count, tick). While a channel is chosen the button wears that channel's icon and a colored dot.
 * Popovers close on Esc / press outside (the Popover's defaults), animate 150ms and drop the motion under `reduceMotion`.
 * Nothing here is per-row state: the inbox `<List>` rows stay signal-free.
 */

const POPUP_CLASS = () => (reduceMotion() ? undefined : POPUP_MOTION);

/** A channel's dot color (a token class of `theme.json`) for the filter button and the dimmed/active rows. */
const CHANNEL_DOT: Record<string, string> = {
  zalo: "bg-accent",
  whatsapp: "bg-success",
  messenger: "bg-messenger",
  email: "bg-warning",
  telegram: "bg-telegram",
};
export const channelDot = (id: string): string => CHANNEL_DOT[id] ?? "bg-ink-secondary";

export interface InboxStatusTabsProps {
  tab: () => InboxTab;
  unread: () => number;
  waiting: () => number;
  onTab: (next: InboxTab) => void;
  moreOpen: () => boolean;
  onMoreOpen: (open: boolean) => void;
}

export function InboxStatusTabs(props: InboxStatusTabsProps) {
  const countOf = (id: InboxTab): string | null => (id === "unread" ? countBadge(props.unread()) : id === "waiting" ? countBadge(props.waiting()) : null);
  return (
    <View testID="inbox-tabs" class="h-7 flex-row items-center gap-0.5">
      <View class="relative h-7 min-w-0 flex-1">
        <Scroll horizontal scrollbar={false} class="h-7 min-w-0 flex-1">
          <View class="flex-row items-center">
            <Each of={rowTabs(props.tab())} key={(t) => t.id}>
              {(t) => (
                <Base
                  testID={`inbox-tab-${t().id}`}
                  selected={props.tab() === t().id}
                  accessibilityLabel={countOf(t().id) === null ? t().label : `${t().label} (${countOf(t().id)})`}
                  onPress={() => props.onTab(t().id)}
                  class={`group h-7 flex-row items-center gap-0.5 rounded-full px-1 cursor-pointer hover:bg-ink/6 active:bg-ink/8 selected:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
                >
                  <Text class="shrink-0 text-[11px] font-medium text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink group-selected:text-ink">{t().label}</Text>
                  <If when={countOf(t().id) !== null}>
                    <Text testID={`inbox-tab-count-${t().id}`} class="shrink-0 text-[11px] font-medium tabular-nums text-ink-secondary group-selected:text-ink">{countOf(t().id)}</Text>
                  </If>
                </Base>
              )}
            </Each>
          </View>
        </Scroll>
        {/* The four tabs fit as they are; with Khách / Người lạ joined the row scrolls, so its right edge fades (16px). */}
        <If when={OVERFLOW_TABS.some((t) => t.id === props.tab())}>
          <View testID="inbox-tabs-fade" class="pointer-events-none absolute right-0 top-0 h-7 w-4 bg-linear-to-l from-panel to-panel/0" />
        </If>
      </View>
      <Popover
        open={props.moreOpen()}
        onOpenChange={(e) => props.onMoreOpen(e.open)}
        placement="bottom"
        align="end"
        offset={6}
        margin={12}
        closeOnEscape
        closeOnPressOutside
        popupClass={POPUP_CLASS()}
        popupStyle={{ backdropFilter: BLUR_FLOAT }}
        popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
        popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
        trigger={
          <Base
            testID="inbox-tab-more"
            accessibilityLabel="Thêm bộ lọc trạng thái"
            tooltip={<Tooltip testID="inbox-tab-more-tooltip" text="Khách, người lạ" placement="bottom" delay={250} />}
            selected={props.moreOpen() || OVERFLOW_TABS.some((t) => t.id === props.tab())}
            class={`h-7 w-6 shrink-0 items-center justify-center rounded-full cursor-pointer hover:bg-ink/6 active:bg-ink/8 selected:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
          >
            <Icon name="ellipsis" size={16} />
          </Base>
        }
      >
        <View testID="inbox-tab-more-popup" class={`min-w-[160px] ${POPUP}`}>
          <Each of={OVERFLOW_TABS} key={(t) => t.id}>
            {(t) => (
              <Base
                testID={`inbox-more-${t().id}`}
                selected={props.tab() === t().id}
                accessibilityLabel={t().label}
                onPress={() => { props.onTab(t().id); props.onMoreOpen(false); }}
                class={`flex-row items-center gap-2 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Text class="min-w-0 flex-1 text-[13px] text-ink">{t().label}</Text>
                <View class="h-4 w-4 items-center justify-center">
                  <If when={props.tab() === t().id}><Icon name="check" size={14} class="tint-ink" /></If>
                </View>
              </Base>
            )}
          </Each>
        </View>
      </Popover>
    </View>
  );
}

export interface ChannelOption {
  id: InboxChannel;
  label: string;
}

export interface InboxChannelFilterProps {
  channel: () => InboxChannel;
  options: () => ChannelOption[];
  /** Conversations with unread messages per channel id (`channelUnreadCounts`). */
  unread: () => Record<string, number>;
  /** Channels with a connected account or a conversation; the others stay listed but dimmed. */
  enabled: (id: InboxChannel) => boolean;
  /** Total unread (the "Mọi kênh" row). */
  unreadAll: () => number;
  onChannel: (next: InboxChannel) => void;
  open: () => boolean;
  onOpen: (open: boolean) => void;
}

const channelIcon = (id: InboxChannel) => (id === "all" ? ("inbox" as const) : channelSpec(id).icon);

export function InboxChannelFilter(props: InboxChannelFilterProps) {
  const active = () => props.channel() !== "all";
  const activeLabel = () => props.options().find((o) => o.id === props.channel())?.label ?? "Mọi kênh";
  return (
    <Popover
      open={props.open()}
      onOpenChange={(e) => props.onOpen(e.open)}
      placement="bottom"
      align="end"
      offset={6}
      margin={12}
      closeOnEscape
      closeOnPressOutside
      popupClass={POPUP_CLASS()}
      popupStyle={{ backdropFilter: BLUR_FLOAT }}
      popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
      popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
      trigger={
        <Base
          testID="inbox-channel-filter"
          selected={active() || props.open()}
          accessibilityLabel={active() ? `Lọc kênh: ${activeLabel()}` : "Lọc theo kênh"}
          tooltip={<Tooltip testID="inbox-channel-filter-tooltip" text={active() ? `Kênh: ${activeLabel()}` : "Lọc theo kênh"} placement="bottom" delay={250} />}
          class={`relative h-8 w-8 shrink-0 items-center justify-center rounded-[8px] cursor-pointer hover:bg-ink/6 active:bg-ink/8 selected:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
        >
          <Icon testID="inbox-channel-filter-icon" name={channelIcon(props.channel())} size={16} class={active() ? "tint-ink" : "tint-ink-secondary"} />
          <If when={active()}>
            <View testID="inbox-channel-filter-dot" class={`absolute right-1 top-1 h-2 w-2 rounded-full border border-panel ${channelDot(props.channel())}`} />
          </If>
        </Base>
      }
    >
      <View testID="inbox-channel-popup" class={`min-w-[220px] ${POPUP}`}>
        <Each of={props.options()} key={(o) => o.id}>
          {(o) => (
            <Base
              testID={`inbox-channel-${o().id}`}
              selected={props.channel() === o().id}
              accessibilityLabel={props.enabled(o().id) ? o().label : `${o().label} (chưa kết nối)`}
              onPress={() => { props.onChannel(o().id); props.onOpen(false); }}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS} ${props.enabled(o().id) ? "" : "opacity-45"}`}
            >
              <Icon name={channelIcon(o().id)} size={16} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">{o().label}</Text>
              <If when={(o().id === "all" ? props.unreadAll() : (props.unread()[o().id] ?? 0)) > 0}>
                <Text testID={`inbox-channel-count-${o().id}`} class="shrink-0 text-xs font-medium tabular-nums text-ink-secondary">
                  {countBadge(o().id === "all" ? props.unreadAll() : (props.unread()[o().id] ?? 0)) ?? ""}
                </Text>
              </If>
              <View class="h-4 w-4 items-center justify-center">
                <If when={props.channel() === o().id}><Icon name="check" size={14} class="tint-ink" /></If>
              </View>
            </Base>
          )}
        </Each>
      </View>
    </Popover>
  );
}

/**
 * The 16px channel glyph pinned to the bottom-right corner of a row's avatar (Beeper style). `channel` is the raw
 * channel key of the row's first channel. No state: safe inside a recycled `<List>` cell.
 */
export function ChannelCorner(props: { channel: () => string | null; testID?: string }) {
  const tone = () => channelSpec(props.channel()).badge.pill.split(" ").filter((c) => c.startsWith("bg-")).join(" ");
  return (
    <If when={props.channel() !== null}>
      <View
        testID={props.testID}
        accessibilityLabel={`Kênh ${channelSpec(props.channel()).label}`}
        class="absolute -bottom-0.5 -right-0.5 h-4 w-4 items-center justify-center rounded-full bg-panel"
      >
        <View class={`h-[14px] w-[14px] items-center justify-center rounded-full ${tone()}`}>
          <Icon name={channelSpec(props.channel()).icon} size={9} class={channelSpec(props.channel()).badge.tint} />
        </View>
      </View>
    </If>
  );
}
