import { reduceMotion, Scroll, Text, View } from "nsh";
import { Button as Base, Checkbox, Popover } from "nsh/base";
import { BLUR_FLOAT, FOCUS, Icon, POPUP, POPUP_FROM, POPUP_ITEM, POPUP_MOTION, PRESS_SCALE, Tooltip } from "../../ui";
import { channelSpec, type FilterableChannelId } from "../../stores/channelRegistry";
import { ChannelBadge } from "./ChannelBadge";
import { countBadge, OVERFLOW_TABS, rowTabs, type InboxTab } from "../../stores/inboxFilter";

/**
 * RS #488: the compact filter area of the inbox.
 *  - `InboxStatusTabs`: ONE horizontally scrollable row (Tất cả · Chưa đọc (n) · Chờ trả lời (n) · Nhóm) + a `⋯` popover
 *    for Khách / Người lạ (the chosen one joins the row for as long as it is chosen).
 *  - `InboxChannelFilter` (RS #510): the "Nền tảng" icon button beside the search box (the tab row has no room for a 24px button next to `⋯` once the counts read 99+: "Nhóm" would be cut); its popover has one checkbox row per platform
 *    (icon, unread count) + "Chọn tất cả" / "Bỏ chọn". Several platforms at once; `InboxChannelChip` shows the choice with an "x".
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
  id: FilterableChannelId;
  label: string;
}

export interface InboxChannelFilterProps {
  /** The platforms ticked in the menu (the raw choice; every platform may be ticked). */
  channels: () => readonly FilterableChannelId[];
  /**
   * RS #517 N3: the platforms the inbox is really narrowed to: empty when the ticks cover every listed platform ("Chọn
   * tất cả" = no filter). The button, its dot/badge and the chip follow this; the ticks follow `channels`. Omitted: the same as `channels`.
   */
  effective?: () => readonly FilterableChannelId[];
  options: () => ChannelOption[];
  /** Conversations with unread messages per channel id (`channelUnreadCounts`), never narrowed by the filter itself. */
  unread: () => Record<string, number>;
  /** Channels with a connected account or a conversation; the others stay listed but dimmed. */
  enabled: (id: FilterableChannelId) => boolean;
  onToggle: (id: FilterableChannelId) => void;
  /** "Chọn tất cả": ticks every listed platform. */
  onSelectAll: () => void;
  /** "Bỏ chọn": back to every platform. */
  onClear: () => void;
  open: () => boolean;
  onOpen: (open: boolean) => void;
}

const channelIcon = (id: FilterableChannelId) => channelSpec(id).icon;

/** The names of the chosen platforms, in the order of the list ("Zalo, WhatsApp"). */
const chosenLabel = (props: Pick<InboxChannelFilterProps, "channels" | "options">, chosen: () => readonly FilterableChannelId[] = props.channels): string =>
  props.options().filter((o) => chosen().includes(o.id)).map((o) => o.label).join(", ");

/**
 * RS #510: the "Nền tảng" button (right of the search box) and its popover: one checkbox row per platform (icon, name,
 * unread count), plus "Chọn tất cả" / "Bỏ chọn". Several platforms can be ticked at once; the popover stays open while
 * ticking and closes on Esc / press outside. While filtering the button wears the platform's icon + a dot (one platform)
 * or the filter glyph + the number of platforms (two or more). Rows are a plain `Each` over a short list: no per-row signal.
 */
export function InboxChannelFilter(props: InboxChannelFilterProps) {
  // The button speaks for the real filter (`effective`); the ticks and the two menu buttons for the raw choice.
  const eff = () => (props.effective ? props.effective() : props.channels());
  const count = () => eff().length;
  const active = () => count() > 0;
  const single = () => (count() === 1 ? eff()[0] : null);
  const ticked = () => props.channels().length;
  const chosen = () => chosenLabel(props, eff);
  const label = () => (active() ? `Nền tảng: ${chosen()}` : "Lọc theo nền tảng");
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
          hasPopup
          expanded={props.open()}
          accessibilityLabel={label()}
          tooltip={<Tooltip testID="inbox-channel-filter-tooltip" text={active() ? `Nền tảng: ${chosen()}` : "Nền tảng"} placement="bottom" delay={250} />}
          class={`relative h-8 w-8 shrink-0 items-center justify-center rounded-[8px] cursor-pointer hover:bg-ink/6 active:bg-ink/8 selected:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
        >
          <Icon testID="inbox-channel-filter-icon" name={single() !== null ? channelIcon(single() as FilterableChannelId) : "list-filter"} size={16} class={active() ? "tint-ink" : "tint-ink-secondary"} />
          <If when={single() !== null}>
            <View testID="inbox-channel-filter-dot" class={`absolute right-1 top-1 h-2 w-2 rounded-full border border-panel ${channelDot(single() ?? "")}`} />
          </If>
          <If when={count() >= 2}>
            <View testID="inbox-channel-filter-badge" class="absolute right-0 top-0.5 h-3.5 min-w-3.5 items-center justify-center rounded-full border border-panel bg-ink px-0.5">
              <Text class="text-[9px] font-semibold leading-3 tabular-nums text-app">{String(count())}</Text>
            </View>
          </If>
        </Base>
      }
    >
      <View testID="inbox-channel-popup" class={`min-w-[232px] ${POPUP}`}>
        <Text class="px-3 pb-1 pt-1.5 text-[11px] font-medium text-ink-tertiary">Nền tảng</Text>
        <Each of={props.options()} key={(o) => o.id}>
          {(o) => (
            <Checkbox
              testID={`inbox-channel-${o().id}`}
              checked={props.channels().includes(o().id)}
              accessibilityLabel={props.enabled(o().id) ? o().label : `${o().label} (chưa kết nối)`}
              onChange={() => props.onToggle(o().id)}
              class={`group flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS} ${props.enabled(o().id) ? "" : "opacity-45"}`}
              indicatorClass="h-4 w-4 items-center justify-center rounded-[4px] border border-hairline bg-app transition duration-150 ease-out group-hover:border-ink/60 checked:border-ink checked:bg-ink"
              indicator={props.channels().includes(o().id) ? <Icon name="check" size={12} class="tint-app" testID={`inbox-channel-${o().id}-tick`} /> : undefined}
            >
              <Icon name={channelIcon(o().id)} size={16} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">{o().label}</Text>
              <If when={(props.unread()[o().id] ?? 0) > 0}>
                <Text testID={`inbox-channel-count-${o().id}`} class="shrink-0 text-xs font-medium tabular-nums text-ink-secondary">
                  {countBadge(props.unread()[o().id] ?? 0) ?? ""}
                </Text>
              </If>
            </Checkbox>
          )}
        </Each>
        <View class="mx-1 my-1 h-px bg-edge" />
        <View class="flex-row items-center gap-1">
          <Base
            testID="inbox-channel-select-all"
            accessibilityLabel="Chọn tất cả nền tảng"
            disabled={ticked() === props.options().length}
            onPress={() => props.onSelectAll()}
            class={`h-7 flex-1 items-center justify-center rounded-[6px] cursor-pointer hover:bg-menu-hover active:bg-menu-active disabled:cursor-default disabled:opacity-40 ${FOCUS}`}
          >
            <Text class="text-xs font-medium text-ink">Chọn tất cả</Text>
          </Base>
          <Base
            testID="inbox-channel-clear"
            accessibilityLabel="Bỏ chọn nền tảng"
            disabled={ticked() === 0}
            onPress={() => props.onClear()}
            class={`h-7 flex-1 items-center justify-center rounded-[6px] cursor-pointer hover:bg-menu-hover active:bg-menu-active disabled:cursor-default disabled:opacity-40 ${FOCUS}`}
          >
            <Text class="text-xs font-medium text-ink">Bỏ chọn</Text>
          </Base>
        </View>
      </View>
    </Popover>
  );
}

/**
 * RS #510: the chip under the tab row while platforms are chosen: their icons, their names and an "x" that clears the
 * choice at once (every platform again). Not rendered when nothing is chosen, so the default layout is unchanged.
 */
export function InboxChannelChip(props: Pick<InboxChannelFilterProps, "channels" | "options" | "onClear">) {
  return (
    <If when={props.channels().length > 0}>
      <View testID="inbox-channel-chip" class="h-6 flex-row items-center gap-1 self-start rounded-full bg-ink/6 pl-2 pr-0.5">
        <Each of={props.channels() as FilterableChannelId[]} key={(id) => id}>
          {(id) => <Icon name={channelIcon(id())} size={12} class="tint-ink-secondary" />}
        </Each>
        <Text testID="inbox-channel-chip-label" class="min-w-0 shrink text-[11px] font-medium text-ink">{chosenLabel(props)}</Text>
        <Base
          testID="inbox-channel-chip-clear"
          accessibilityLabel="Bỏ lọc nền tảng"
          onPress={() => props.onClear()}
          class={`h-5 w-5 items-center justify-center rounded-full cursor-pointer hover:bg-ink/8 active:bg-ink/12 ${PRESS_SCALE} ${FOCUS}`}
        >
          <Icon name="x" size={12} class="tint-ink-secondary" />
        </Base>
      </View>
    </If>
  );
}

/**
 * The channel badge pinned to the bottom-right corner of a row's avatar (RS #494: the shared `ChannelBadge`, `corner`
 * variant: 16px brand glyph with a 2px ring). `channel` is the raw key of the row's LAST message channel. No state: safe
 * inside a recycled `<List>` cell.
 */
export function ChannelCorner(props: { channel: () => string | null; testID?: string; ringClass?: string }) {
  return (
    <If when={props.channel() !== null}>
      <View class="absolute -bottom-1 -right-1">
        <ChannelBadge variant="corner" channel={props.channel() ?? ""} testID={props.testID} ringClass={props.ringClass} />
      </View>
    </If>
  );
}
