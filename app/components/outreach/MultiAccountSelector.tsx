import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Badge, FOCUS, Icon, PRESS_SCALE, Tooltip } from "../../ui";
import type { BadgeTone } from "../../ui/Badge";
import {
  accountColorSpec,
  formatCompactQuota,
  parseRatePolicy,
  type AccountCircuitBreakerStatus,
  type AccountColorTag,
  type RotationStrategy,
} from "../../stores/accounts";

export interface MultiAccountOption {
  /** Stable selection key (e.g. accountKey for Zalo, String(id) for WA/Email/Unified). */
  key: string;
  /** Optional numeric `channel_account_id`. */
  accountId?: number | null;
  /** Nickname or display name. */
  label: string;
  /** Optional secondary line (phone, email, SMTP host). */
  subtitle?: string | null;
  /** Semantic color dot token. */
  colorTag?: AccountColorTag;
  /** Today's outbound count (from `accounts.list` / `accounts.health`). */
  todayOutbound?: number;
  /** Optional `ratePolicyJson` for daily cap quota badge (`18/50 tin`). */
  ratePolicyJson?: string | null;
  /** True when the account is connected/running. */
  online: boolean;
  /** True when the account is paused. */
  paused?: boolean;
  /** Optional status label override (defaults to `Đang chạy` / `Tạm dừng` / `Chưa kết nối`). */
  statusLabel?: string;
  /** Optional extra badge (e.g. `OAuth2 Google`, `OAuth2 Microsoft 365`, `App Password`). */
  extraBadge?: { label: string; tone: BadgeTone } | null;
  /** Parsed Circuit Breaker health status. */
  health?: AccountCircuitBreakerStatus | null;
  /** Exact testID override for this account row (preserves legacy test selectors). */
  testID?: string;
}

export interface RotationStrategyPickerProps {
  value: () => RotationStrategy;
  onChange: (strategy: RotationStrategy) => void;
  testIDPrefix: string;
  compact?: boolean;
}

const STRATEGIES: readonly {
  id: RotationStrategy;
  title: string;
  description: string;
  icon: "refresh-cw" | "pin";
}[] = [
  {
    id: "round_robin",
    title: "Xoay vòng đều (Round-Robin)",
    description: "Chia đều lượt gửi giữa các tài khoản khỏe còn hạn mức.",
    icon: "refresh-cw",
  },
  {
    id: "sticky",
    title: "Ưu tiên nick cũ (Sticky)",
    description: "Ưu tiên đúng tài khoản đã từng nhắn khách; tự xoay vòng nếu chưa có hoặc nick cũ đang tạm nghỉ.",
    icon: "pin",
  },
];

/** Reusable Round-Robin vs Sticky strategy picker (0 raw hex, semantic tokens, 150ms motion). */
export function RotationStrategyPicker(props: RotationStrategyPickerProps) {
  return (
    <View testID={`${props.testIDPrefix}-strategy`} class="gap-1.5">
      <Text class="text-xs font-medium text-ink-secondary">Chiến lược phân phối tài khoản</Text>
      <View class={props.compact ? "gap-1.5" : "flex-row flex-wrap gap-2"}>
        <Each of={STRATEGIES} key={(s) => s.id}>
          {(s) => {
            const active = () => props.value() === s().id;
            return (
              <BaseButton
                testID={`${props.testIDPrefix}-strategy-${s().id}`}
                selected={active()}
                accessibilityLabel={s().title}
                tooltip={<Tooltip text={s().description} placement="top" delay={250} />}
                onPress={() => props.onChange(s().id)}
                class={`${props.compact ? "w-full" : "min-w-[200px] flex-1"} flex-row items-start gap-2 rounded-[10px] border px-2.5 py-2 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out motion-reduce:transition-none ${PRESS_SCALE} ${FOCUS} ${
                  active()
                    ? "border-accent bg-accent/10"
                    : "border-edge bg-inset hover:border-hairline hover:bg-ink/6"
                }`}
              >
                <View
                  class={`mt-0.5 h-4 w-4 shrink-0 items-center justify-center rounded-full border ${
                    active() ? "border-accent bg-accent" : "border-hairline bg-app"
                  }`}
                >
                  <If when={active()}>
                    <View class="h-1.5 w-1.5 rounded-full bg-accent-ink" />
                  </If>
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Icon
                      name={s().icon}
                      size={13}
                      class={active() ? "shrink-0 tint-accent-text" : "shrink-0 tint-ink-secondary"}
                    />
                    <Text
                      class={`min-w-0 flex-1 truncate text-xs font-semibold ${
                        active() ? "text-accent-text" : "text-ink"
                      }`}
                    >
                      {s().title}
                    </Text>
                  </View>
                  <Text class="text-[11px] leading-[1.35] text-ink-secondary">{s().description}</Text>
                </View>
              </BaseButton>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

export interface MultiAccountSelectorProps {
  title?: string;
  items: () => readonly MultiAccountOption[];
  selectedKeys: () => readonly string[];
  onToggle: (key: string) => void;
  strategy?: () => RotationStrategy;
  onStrategyChange?: (strategy: RotationStrategy) => void;
  testIDPrefix: string;
  emptyText?: string;
  emptyTestID?: string;
  showStrategy?: boolean;
  compact?: boolean;
}

function cooldownTooltipOf(health: AccountCircuitBreakerStatus | null | undefined): string | null {
  if (!health || !health.isCoolingDown) return null;
  const parts: string[] = [];
  if (health.reasonVi) parts.push(health.reasonVi);
  else if (health.reasonCode) parts.push(`Mã chống chặn: ${health.reasonCode}`);
  else parts.push("Tài khoản đang tạm nghỉ chống chặn tự động.");
  if (health.cooldownUntilTimeLabel) parts.push(`Mở lại dự kiến lúc ${health.cooldownUntilTimeLabel}.`);
  return parts.join(" ");
}

function quotaToneOf(todayOutbound: number, ratePolicyJson?: string | null): BadgeTone {
  const cap = parseRatePolicy(ratePolicyJson).dailyCap;
  if (cap === null || cap <= 0) return "neutral";
  if (todayOutbound >= cap) return "danger";
  if (todayOutbound / cap >= 0.8) return "warning";
  return "neutral";
}

/**
 * Shared multi-account checklist + Round-Robin/Sticky strategy selector for Zalo, WhatsApp, Email & Unified Campaigns.
 * Pure NSH TSX, 100% semantic tokens (0 raw hex), 0 per-row signals, 0 glass.
 */
export function MultiAccountSelector(props: MultiAccountSelectorProps) {
  const selectedSet = () => new Set(props.selectedKeys());
  const showStrategy = () =>
    props.showStrategy !== false && props.strategy !== undefined && props.onStrategyChange !== undefined;

  return (
    <View testID={`${props.testIDPrefix}-selector`} class="gap-2.5">
      <If when={props.title !== undefined && props.title !== ""}>
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-xs font-medium text-ink-secondary">{props.title ?? ""}</Text>
          <Text testID={`${props.testIDPrefix}-count`} class="text-xs tabular-nums text-ink-secondary">
            {`${props.selectedKeys().length}/${props.items().length} đã chọn`}
          </Text>
        </View>
      </If>

      <If when={props.items().length === 0}>
        <Text testID={props.emptyTestID ?? `${props.testIDPrefix}-empty`} class="text-[13px] text-ink-secondary">
          {props.emptyText ?? "Chưa có tài khoản gửi nào. Vào Cài đặt để kết nối."}
        </Text>
      </If>

      <If when={props.items().length > 0}>
        <View class="gap-1.5">
          <Each of={props.items()} key={(item) => item.key}>
            {(item) => {
              const checked = () => selectedSet().has(item().key);
              const color = () => accountColorSpec(item().colorTag);
              const cooling = () => item().health?.isCoolingDown === true;
              const cooldownTip = () => cooldownTooltipOf(item().health);
              const showQuota = () =>
                item().todayOutbound !== undefined || (item().ratePolicyJson !== undefined && item().ratePolicyJson !== null && item().ratePolicyJson !== "{}");
              const statusInfo = (): { label: string; tone: BadgeTone } => {
                if (cooling()) {
                  return {
                    label: item().health?.cooldownUntilTimeLabel
                      ? `Cooldown chống chặn · ${item().health?.cooldownUntilTimeLabel}`
                      : "Cooldown chống chặn",
                    tone: "warning",
                  };
                }
                if (item().paused) return { label: "Tạm dừng", tone: "neutral" };
                if (item().online) return { label: item().statusLabel ?? "Đang chạy", tone: "success" };
                return { label: item().statusLabel ?? "Chưa kết nối", tone: "neutral" };
              };
              const quotaLabel = () => formatCompactQuota(item().todayOutbound ?? 0, item().ratePolicyJson);

              return (
                <BaseButton
                  testID={item().testID ?? `${props.testIDPrefix}-item-${item().key}`}
                  selected={checked()}
                  accessibilityLabel={item().label}
                  tooltip={
                    cooldownTip() !== null
                      ? <Tooltip text={cooldownTip() ?? ""} placement="top" delay={200} />
                      : undefined
                  }
                  onPress={() => props.onToggle(item().key)}
                  class={`${props.compact ? "gap-1.5" : "flex-row items-center gap-2"} rounded-[8px] border px-2.5 py-2 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out motion-reduce:transition-none ${FOCUS} ${
                    cooling()
                      ? checked()
                        ? "border-warning/60 bg-warning/10"
                        : "border-warning/35 bg-inset hover:bg-warning/8"
                      : checked()
                        ? "border-accent/50 bg-accent/8"
                        : "border-edge bg-inset hover:border-hairline hover:bg-ink/6"
                  }`}
                >
                  <If when={props.compact === true}>
                    <View class="gap-1.5">
                      <View class="flex-row items-center gap-2">
                        {/* Checkbox mark */}
                        <View
                          class={`h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-150 ease-out ${
                            checked() ? "border-ink bg-ink" : "border-hairline bg-app"
                          }`}
                        >
                          <If when={checked()}>
                            <Icon name="check" size={11} class="tint-app" />
                          </If>
                        </View>
                        {/* Color dot */}
                        <View class={`h-2.5 w-2.5 shrink-0 rounded-full ${color().dotClass}`} />
                        {/* Full-width nickname */}
                        <Text class="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">{item().label}</Text>
                      </View>
                      <If when={(item().subtitle ?? "").trim() !== ""}>
                        <Text class="truncate pl-6 text-[11px] text-ink-secondary">{item().subtitle ?? ""}</Text>
                      </If>
                      <View class="flex-row flex-wrap items-center gap-1 pl-6">
                        <If when={item().extraBadge !== null && item().extraBadge !== undefined}>
                          <Badge
                            label={item().extraBadge?.label ?? ""}
                            tone={item().extraBadge?.tone ?? "neutral"}
                          />
                        </If>
                        <If when={showQuota()}>
                          <Badge
                            testID={`${props.testIDPrefix}-quota-${item().key}`}
                            label={quotaLabel()}
                            tone={quotaToneOf(item().todayOutbound ?? 0, item().ratePolicyJson)}
                          />
                        </If>
                        <Badge
                          testID={`${props.testIDPrefix}-status-${item().key}`}
                          label={statusInfo().label}
                          tone={statusInfo().tone}
                        />
                      </View>
                    </View>
                  </If>

                  <If when={props.compact !== true}>
                    {/* Checkbox mark */}
                    <View
                      class={`h-4 w-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-150 ease-out ${
                        checked() ? "border-ink bg-ink" : "border-hairline bg-app"
                      }`}
                    >
                      <If when={checked()}>
                        <Icon name="check" size={11} class="tint-app" />
                      </If>
                    </View>

                    {/* Color dot */}
                    <View class={`h-2.5 w-2.5 shrink-0 rounded-full ${color().dotClass}`} />

                    {/* Name & subtitle */}
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="truncate text-[13px] font-medium text-ink">{item().label}</Text>
                      <If when={(item().subtitle ?? "").trim() !== ""}>
                        <Text class="truncate text-[11px] text-ink-secondary">{item().subtitle ?? ""}</Text>
                      </If>
                    </View>

                    {/* Badges: optional auth/extra + quota + status/cooldown */}
                    <View class="shrink-0 flex-row flex-wrap items-center justify-end gap-1">
                      <If when={item().extraBadge !== null && item().extraBadge !== undefined}>
                        <Badge
                          label={item().extraBadge?.label ?? ""}
                          tone={item().extraBadge?.tone ?? "neutral"}
                        />
                      </If>
                      <If when={showQuota()}>
                        <Badge
                          testID={`${props.testIDPrefix}-quota-${item().key}`}
                          label={quotaLabel()}
                          tone={quotaToneOf(item().todayOutbound ?? 0, item().ratePolicyJson)}
                        />
                      </If>
                      <Badge
                        testID={`${props.testIDPrefix}-status-${item().key}`}
                        label={statusInfo().label}
                        tone={statusInfo().tone}
                      />
                    </View>
                  </If>
                </BaseButton>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={showStrategy()}>
        <RotationStrategyPicker
          value={props.strategy!}
          onChange={props.onStrategyChange!}
          testIDPrefix={props.testIDPrefix}
          compact={props.compact}
        />
      </If>
    </View>
  );
}
