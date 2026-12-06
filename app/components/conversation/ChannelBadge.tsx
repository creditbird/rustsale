import { Text, View } from "nsh";
import { Icon, type IconName } from "../../ui";
import {
  channelDisplayLabel,
  normalizeChannelKey,
  resolveItemChannels,
  type ChannelBadgeSummary,
  type InboxReplyTarget,
  type NormalizedChannel,
} from "../../stores/conversationAdv";

interface ChannelVisual {
  icon: IconName;
  pill: string;
  text: string;
  tint: string;
}

const CHANNEL_VISUAL: Record<NormalizedChannel, ChannelVisual> = {
  zalo: {
    icon: "message-circle",
    pill: "border border-accent/25 bg-accent/15",
    text: "text-accent-text",
    tint: "tint-accent-text",
  },
  messenger: {
    icon: "message-square",
    pill: "border border-focus/30 bg-focus/12",
    text: "text-accent-text",
    tint: "tint-accent-text",
  },
  whatsapp: {
    icon: "phone",
    pill: "border border-success/25 bg-success/15",
    text: "text-success",
    tint: "tint-success",
  },
  email: {
    icon: "mail",
    pill: "border border-warning/25 bg-warning/15",
    text: "text-warning",
    tint: "tint-warning",
  },
  other: {
    icon: "globe",
    pill: "border border-edge bg-ink/8",
    text: "text-ink-secondary",
    tint: "tint-ink-secondary",
  },
};

export interface ChannelBadgeProps {
  channel: string;
  size?: "xs" | "sm";
  /** High-contrast neutral pill when placed inside an outbound dark user bubble. */
  onDarkBubble?: boolean;
  testID?: string;
}

/** Compact pill distinguishing Zalo, Messenger/Facebook, WhatsApp and Email across inbox, header and bubbles. */
export function ChannelBadge(props: ChannelBadgeProps) {
  const key = () => normalizeChannelKey(props.channel);
  const visual = () => CHANNEL_VISUAL[key()];
  const label = () => channelDisplayLabel(props.channel);
  const compact = () => (props.size ?? "xs") === "xs";

  return (
    <View
      testID={props.testID}
      accessibilityLabel={`Kênh ${label()}`}
      class={`self-start flex-row items-center rounded-full ${compact() ? "gap-1 px-1.5 py-0.5" : "gap-1.5 px-2 py-0.5"} ${props.onDarkBubble ? "border border-bubble-user-ink/20 bg-bubble-user-ink/15" : visual().pill}`}
    >
      <Icon
        name={visual().icon}
        size={compact() ? 11 : 12}
        class={props.onDarkBubble ? "tint-bubble-user-ink" : visual().tint}
      />
      <Text
        class={`${compact() ? "text-[11px]" : "text-xs"} font-medium leading-none ${props.onDarkBubble ? "text-bubble-user-ink" : visual().text}`}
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

/** Renders a row of unique channel pills for an inbox item or open conversation header. */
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
