import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS, Icon, Tooltip } from "../../ui";
import { channelSpec } from "../../stores/channelRegistry";
import {
  channelDisplayLabel,
  channelFilterTooltip,
  isAllChannelsActive,
  isChannelEnabled,
  normalizeChannelKey,
  resolveItemChannels,
  type ChannelBadgeSummary,
  type ChannelFilterOption,
  type InboxReplyTarget,
} from "../../stores/conversationAdv";

export const CHANNEL_FILTER_ALL_ACTIVE_PILL =
  "border-ink bg-ink hover:bg-ink/90 active:bg-ink/80";

export const CHANNEL_FILTER_OFF_PILL =
  "opacity-45 border-edge bg-inset/50 hover:opacity-80 hover:bg-ink/6 active:bg-ink/8";

/** Returns the pill class string for either the "All" button or a channel toggle pill. */
export function channelFilterPillClass(
  kind: "all" | "channel",
  channel: string | null,
  active: boolean,
): string {
  const base = `h-6 flex-row items-center rounded-full border px-2.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out ${FOCUS}`;
  if (kind === "all") {
    return `${base} gap-1 ${active ? CHANNEL_FILTER_ALL_ACTIVE_PILL : CHANNEL_FILTER_OFF_PILL}`;
  }
  const visual = channelSpec(channel).filter;
  return `${base} gap-1.5 ${active ? visual.activePill : CHANNEL_FILTER_OFF_PILL}`;
}

export interface ChannelBadgeProps {
  channel: string;
  size?: "xs" | "sm";
  /** Natural-color high-contrast pill when placed inside an outbound user bubble (Daylight & Midnight WCAG AA). */
  onDarkBubble?: boolean;
  testID?: string;
}

/** Compact pill distinguishing Zalo, Messenger/Facebook, WhatsApp and Email across inbox, header and bubbles. */
export function ChannelBadge(props: ChannelBadgeProps) {
  const key = () => normalizeChannelKey(props.channel);
  const spec = () => channelSpec(props.channel);
  const visual = () => spec().badge;
  const label = () => channelDisplayLabel(props.channel);
  const compact = () => (props.size ?? "xs") === "xs";
  const onOutbound = () => Boolean(props.onDarkBubble);
  const pillClass = () => (onOutbound() ? "border border-bubble-user-edge bg-app/75" : visual().pill);
  const iconTint = () => (onOutbound() && key() === "other" ? "tint-bubble-user-ink" : visual().tint);
  const textTone = () => (onOutbound() && key() === "other" ? "text-bubble-user-ink" : visual().text);

  return (
    <View
      testID={props.testID}
      accessibilityLabel={`Kênh ${label()}`}
      class={`select-none self-start flex-row items-center rounded-full ${compact() ? "gap-1 px-1.5 py-0.5" : "gap-1.5 px-2 py-0.5"} ${pillClass()}`}
    >
      <Icon
        name={spec().icon}
        size={compact() ? 11 : 12}
        class={iconTint()}
      />
      <Text
        class={`select-none ${compact() ? "text-[11px]" : "text-xs"} font-medium leading-none ${textTone()}`}
      >
        {label()}
      </Text>
    </View>
  );
}

export interface ChannelBadgeRowProps {
  channels?: ChannelBadgeSummary[];
  replyTargets?: InboxReplyTarget[];
  size?: "xs" | "sm";
  testIDPrefix?: string;
}

/** Renders a static row of unique channel pills for inbox rows, single-channel headers, or group headers. */
export function ChannelBadgeRow(props: ChannelBadgeRowProps) {
  const list = () =>
    resolveItemChannels({
      channels: props.channels,
      replyTargets: props.replyTargets ?? [],
    });

  return (
    <If when={list().length > 0}>
      <View class="flex-row flex-wrap items-center gap-1">
        <Each of={list()} key={(ch) => normalizeChannelKey(ch)}>
          {(ch) => (
            <ChannelBadge
              channel={ch()}
              size={props.size ?? "xs"}
              testID={props.testIDPrefix ? `${props.testIDPrefix}-${normalizeChannelKey(ch())}` : undefined}
            />
          )}
        </Each>
      </View>
    </If>
  );
}

export interface ChannelViewFilterProps {
  options: () => ChannelFilterOption[];
  activeChannels: () => string[];
  onToggle: (channel: string) => void;
  onSelectAll: () => void;
}

/**
 * Interactive multi-select channel view filter for multi-channel conversation headers.
 * Provides a quick "Tất cả" pill plus per-channel toggles with high-contrast Active vs Off states
 * in both Daylight and Midnight themes, Lucide icons, message counts, and Vietnamese tooltips.
 */
export function ChannelViewFilter(props: ChannelViewFilterProps) {
  const availableKeys = () => props.options().map((o) => o.channel);
  const isAll = () => isAllChannelsActive(availableKeys(), props.activeChannels());
  const activeCount = () =>
    props.options().filter((o) => isChannelEnabled(o.channel, props.activeChannels())).length;

  return (
    <If when={props.options().length >= 2}>
      <View testID="header-channel-filter" class="flex-row flex-wrap items-center gap-1.5 pt-0.5">
        <BaseButton
          testID="header-channel-filter-all"
          selected={isAll()}
          accessibilityLabel={
            isAll() ? "Tất cả kênh (đang bật)" : "Tất cả kênh (bấm để bật tất cả)"
          }
          tooltip={
            <Tooltip
              testID="header-channel-filter-all-tooltip"
              text={channelFilterTooltip("all", { active: isAll(), isAllActive: isAll() })}
              placement="bottom"
              delay={250}
            />
          }
          onPress={() => props.onSelectAll()}
          class={channelFilterPillClass("all", null, isAll())}
        >
          <Text
            class={`select-none text-[11px] leading-none ${isAll() ? "font-semibold text-app" : "font-medium text-ink-tertiary"}`}
          >
            Tất cả
          </Text>
        </BaseButton>

        <Each of={props.options()} key={(opt) => opt.normalized}>
          {(opt) => {
            const active = () => isChannelEnabled(opt().channel, props.activeChannels());
            const isLastActive = () => active() && activeCount() <= 1;
            const spec = () => channelSpec(opt().channel);
            const visual = () => spec().filter;
            const tip = () =>
              channelFilterTooltip("channel", {
                label: opt().label,
                active: active(),
                isAllActive: isAll(),
                isLastActive: isLastActive(),
              });

            return (
              <BaseButton
                testID={`header-channel-filter-${opt().normalized}`}
                selected={active()}
                accessibilityLabel={`${opt().label} (${active() ? "đang bật" : "đang ẩn"})`}
                tooltip={
                  <Tooltip
                    testID={`header-channel-filter-${opt().normalized}-tooltip`}
                    text={tip()}
                    placement="bottom"
                    delay={250}
                  />
                }
                onPress={() => props.onToggle(opt().channel)}
                class={channelFilterPillClass("channel", opt().channel, active())}
              >
                <Icon
                  name={spec().icon}
                  size={12}
                  class={active() ? visual().activeTint : "tint-ink-tertiary"}
                />
                <Text
                  class={`select-none text-[11px] leading-none ${active() ? `font-semibold ${visual().activeText}` : "font-medium text-ink-tertiary"}`}
                >
                  {opt().label}
                </Text>
                <If when={opt().messageCount > 0}>
                  <View
                    testID={`header-channel-filter-count-${opt().normalized}`}
                    class={`rounded-full px-1.5 py-0.5 ${active() ? visual().activeCountBg : "bg-ink/8"}`}
                  >
                    <Text
                      class={`select-none text-[10px] font-semibold leading-none tabular-nums ${active() ? visual().activeCountText : "text-ink-tertiary"}`}
                    >
                      {String(opt().messageCount)}
                    </Text>
                  </View>
                </If>
              </BaseButton>
            );
          }}
        </Each>
      </View>
    </If>
  );
}
