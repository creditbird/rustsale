import { Text, token, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS, Icon, Tooltip } from "../../ui";
import { channelSpec } from "../../stores/channelRegistry";
import {
  channelDisplayLabel,
  channelFilterTooltip,
  isAllFilterKeysActive,
  isFilterKeyEnabled,
  normalizeChannelKey,
  resolveItemChannels,
  type ChannelBadgeSummary,
  type ChannelFilterOption,
  type InboxReplyTarget,
} from "../../stores/conversationAdv";
import { accountColorSpec } from "../../stores/accounts";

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
  /** Raw channel key (`zalo`, `whatsapp`, `facebook`/`messenger`, `email`, `telegram`...). */
  channel: string;
  /**
   * `glyph`: the bare round brand glyph (16px disc). `corner`: the glyph with a 2px ring in the surface colour, for the
   * corner of an avatar or the chat header. `chip`: glyph + name in a small pill, only for a conversation merged from
   * several channels (bubble meta, member profile, forward list).
   */
  variant?: "glyph" | "corner" | "chip";
  size?: "xs" | "sm";
  /** The ring class of `corner` (the surface the badge sits on: `bg-panel` in the inbox, `bg-app` in the chat). */
  ringClass?: string;
  /** Natural-color high-contrast pill when placed inside an outbound user bubble (Daylight & Midnight WCAG AA). */
  onDarkBubble?: boolean;
  testID?: string;
}

/** Disc diameter in points per variant: the glyph is 16px (14px inside a chip), `corner` adds a 2px ring. */
export const CHANNEL_GLYPH_PX = 16;
const CHIP_GLYPH_PX = 14;

/** The round brand glyph of a channel: its own icon on its own colour (Zalo Z, WhatsApp phone, Messenger bolt, Telegram plane, Email envelope). */
function ChannelGlyph(props: { channel: string; px: number }) {
  const glyph = () => channelSpec(props.channel).glyph;
  const gradient = () => {
    const g = glyph().gradient;
    return g === undefined ? undefined : `linear-gradient(135deg, ${token(g[0])}, ${token(g[1])})`;
  };
  return (
    <View
      testID={`channel-glyph-${normalizeChannelKey(props.channel)}`}
      importantForAccessibility="no"
      style={{ width: props.px, height: props.px, backgroundImage: gradient() }}
      class={`shrink-0 items-center justify-center rounded-full ${glyph().bg}`}
    >
      <Icon name={channelSpec(props.channel).icon} size={Math.round(props.px * 0.62)} class={glyph().tint} />
    </View>
  );
}

/** The one channel badge of the inbox row corner, the chat header and the chip of a merged conversation. */
export function ChannelBadge(props: ChannelBadgeProps) {
  const key = () => normalizeChannelKey(props.channel);
  const label = () => channelDisplayLabel(props.channel);
  const variant = () => props.variant ?? "chip";
  const onOutbound = () => Boolean(props.onDarkBubble);
  const compact = () => (props.size ?? "xs") === "xs";
  const pillClass = () => (onOutbound() ? "border border-bubble-user-edge bg-app/75" : channelSpec(props.channel).badge.pill);
  const textTone = () => (onOutbound() && key() === "other" ? "text-bubble-user-ink" : channelSpec(props.channel).badge.text);

  return (
    <>
      <If when={variant() === "glyph"}>
        <View testID={props.testID} accessibilityLabel={`Kênh ${label()}`} class="select-none self-start">
          <ChannelGlyph channel={props.channel} px={CHANNEL_GLYPH_PX} />
        </View>
      </If>
      <If when={variant() === "corner"}>
        <View
          testID={props.testID}
          accessibilityLabel={`Kênh ${label()}`}
          class={`select-none items-center justify-center rounded-full p-0.5 ${props.ringClass ?? "bg-panel"}`}
        >
          <ChannelGlyph channel={props.channel} px={CHANNEL_GLYPH_PX} />
        </View>
      </If>
      <If when={variant() === "chip"}>
        <View
          testID={props.testID}
          accessibilityLabel={`Kênh ${label()}`}
          class={`select-none self-start flex-row items-center rounded-full ${compact() ? "gap-1 py-0.5 pl-1 pr-1.5" : "gap-1.5 py-0.5 pl-1 pr-2"} ${pillClass()}`}
        >
          <ChannelGlyph channel={props.channel} px={CHIP_GLYPH_PX} />
          <Text class={`select-none ${compact() ? "text-[11px]" : "text-xs"} font-medium leading-none ${textTone()}`}>{label()}</Text>
        </View>
      </If>
    </>
  );
}

export interface ChannelBadgeRowProps {
  channels?: ChannelBadgeSummary[];
  replyTargets?: InboxReplyTarget[];
  size?: "xs" | "sm";
  testIDPrefix?: string;
  /** `glyph`: the bare round brand glyphs (chat header, RS #494); `chip`: glyph + name pills (default). */
  variant?: "glyph" | "chip";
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
              variant={props.variant ?? "chip"}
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
  const optKey = (o: ChannelFilterOption): string => o.key ?? o.normalized;
  const availableKeys = () => props.options().map(optKey);
  const isAll = () => isAllFilterKeysActive(availableKeys(), props.activeChannels());
  const activeCount = () =>
    props.options().filter((o) => isFilterKeyEnabled(optKey(o), props.activeChannels())).length;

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

        <Each of={props.options()} key={(opt) => opt.key ?? opt.normalized}>
          {(opt) => {
            const key = () => optKey(opt());
            const isPerConv = () => key().startsWith("conv:");
            const active = () => isFilterKeyEnabled(key(), props.activeChannels());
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
            const pillTestId = () =>
              isPerConv() && opt().conversationId
                ? `header-channel-filter-conv-${opt().conversationId}`
                : `header-channel-filter-${opt().normalized}`;
            const countTestId = () =>
              isPerConv() && opt().conversationId
                ? `header-channel-filter-count-conv-${opt().conversationId}`
                : `header-channel-filter-count-${opt().normalized}`;

            return (
              <BaseButton
                testID={pillTestId()}
                selected={active()}
                accessibilityLabel={`${opt().label} (${active() ? "đang bật" : "đang ẩn"})`}
                tooltip={
                  <Tooltip
                    testID={`${pillTestId()}-tooltip`}
                    text={tip()}
                    placement="bottom"
                    delay={250}
                  />
                }
                onPress={() => props.onToggle(isPerConv() ? key() : opt().channel)}
                class={channelFilterPillClass("channel", opt().channel, active())}
              >
                <Icon
                  name={spec().icon}
                  size={12}
                  class={active() ? visual().activeTint : "tint-ink-tertiary"}
                />
                <If when={isPerConv() && Boolean(opt().colorTag)}>
                  <View
                    class={`h-2.5 w-2.5 shrink-0 items-center justify-center rounded-full ${active() ? "bg-accent-ink/95" : ""}`}
                  >
                    <View
                      class={`h-1.5 w-1.5 rounded-full ${accountColorSpec(opt().colorTag).dotClass}`}
                    />
                  </View>
                </If>
                <Text
                  class={`select-none text-[11px] leading-none ${active() ? `font-semibold ${visual().activeText}` : "font-medium text-ink-tertiary"}`}
                >
                  {opt().label}
                </Text>
                <If when={opt().messageCount > 0}>
                  <View
                    testID={countTestId()}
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
