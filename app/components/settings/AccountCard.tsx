import { Image, reduceMotion, Text, View } from "nsh";
import { Button as BaseButton, Menu, MenuItem, MenuSeparator } from "nsh/base";
import {
  Badge,
  BLUR_FLOAT,
  Button,
  CARD,
  FOCUS,
  Icon,
  IconButton,
  POPUP,
  POPUP_FROM,
  POPUP_ITEM,
  POPUP_MOTION,
  PRESS_SCALE,
  Tooltip,
} from "../../ui";
import type { BadgeTone } from "../../ui/Badge";
import {
  accountColorSpec,
  accountNickname,
  deriveAccountVisualStatus,
  formatDailyQuota,
  isSyntheticAccountKey,
  maskProxyUrl,
  parseAccountHealth,
  parseRatePolicy,
  type ManagedAccount,
} from "../../stores/accounts";
import { safeMediaUrl } from "../../stores/conversationAdv";
import { ChannelCorner } from "../conversation/InboxFilterBar";

/** 6 semantic avatar surface pairs from `app/theme.json` (0 raw hex). */
const AVATAR_TONES = [
  { bg: "bg-avatar-1-bg", fg: "text-avatar-1-fg" },
  { bg: "bg-avatar-2-bg", fg: "text-avatar-2-fg" },
  { bg: "bg-avatar-3-bg", fg: "text-avatar-3-fg" },
  { bg: "bg-avatar-4-bg", fg: "text-avatar-4-fg" },
  { bg: "bg-avatar-5-bg", fg: "text-avatar-5-fg" },
  { bg: "bg-avatar-6-bg", fg: "text-avatar-6-fg" },
] as const;

function initialsOf(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[parts.length - 1]![0] ?? ""}`.toUpperCase();
}

function toneFor(seed: string): (typeof AVATAR_TONES)[number] {
  let h = 0;
  for (let i = 0; i < seed.length; i += 1) h = (h * 31 + seed.charCodeAt(i)) | 0;
  return AVATAR_TONES[Math.abs(h) % AVATAR_TONES.length]!;
}

export interface AccountCardProps {
  account: () => ManagedAccount;
  /** Optional channel-specific secondary subtitle (e.g. phone, SMTP host:port, FB Page ID). */
  subtitle?: () => string;
  /** Optional safe avatar image URL (Zalo / Facebook). */
  avatarUrl?: () => string | null;
  /** Optional extra status badge (e.g. Zalo "Hợp lệ" / "Hết hạn" / Facebook "Token hợp lệ"). */
  extraBadge?: () => { label: string; tone: BadgeTone } | null;
  /** Optional explicit override for primary status badge (prevents contradicting auth error with "Đang chạy"). */
  statusOverride?: () => { label: string; tone: BadgeTone; needsRelogin: boolean } | null;
  /** Optional localized error string displayed below metadata. */
  errorText?: () => string | null;
  /** TestID overrides to preserve 100% legacy test compatibility per channel. */
  cardTestID?: string;
  errorTestID?: string;
  verifyTestID?: string;
  reconnectTestID?: string;
  deleteTestID?: string;
  editTestID?: string;
  /** Whether Wave 1 daemon RPC actions (pause/resume/meta/default) are available for this row. */
  supportsDaemonMeta?: boolean;
  /** Busy guard for action buttons. */
  busy?: () => boolean;
  /** Primary actions. */
  onTogglePause?: () => void;
  onVerify?: () => void;
  onReconnect?: () => void;
  onEditMeta?: () => void;
  onSetDefault?: () => void;
  onEditSafety?: () => void;
  onEditChannelConfig?: () => void;
  onSyncNow?: () => void;
  onRemove?: () => void;
}

/**
 * Unified AccountCard for all 5 channels (Zalo, WhatsApp, Telegram, Email, Facebook) in Settings -> Tài khoản kênh.
 * Design: 36px avatar + ChannelCorner, semantic color dot, nickname + [Mặc định] badge, unambiguous status,
 * today's quota from `accounts.health`, Pause/Resume + Check + `nsh/base` `<Menu>` (`⋯`).
 */
export function AccountCard(props: AccountCardProps) {
  const acc = () => props.account();
  const nick = () => accountNickname(acc());
  const color = () => accountColorSpec(acc().colorTag);
  const visual = () => props.statusOverride?.() ?? deriveAccountVisualStatus(acc());
  const isPaused = () => acc().pausedAt !== null && acc().pausedAt !== "" || acc().status === "paused";
  const safeAvatar = () => safeMediaUrl(props.avatarUrl?.() ?? null);
  const tone = () => toneFor(`${acc().channel}:${acc().id}:${nick()}`);
  const canDaemon = () => props.supportsDaemonMeta !== false && acc().id > 0;
  const subline = () => {
    const parts: string[] = [];
    const cur = acc();
    const custom = props.subtitle?.().trim() ?? "";
    if (custom !== "") {
      if (!isSyntheticAccountKey(custom, cur.id)) parts.push(custom);
    } else {
      const dn = cur.displayName.trim();
      if (dn !== "" && dn !== nick() && !isSyntheticAccountKey(dn, cur.id)) parts.push(dn);
      const pk = cur.providerAccountKey.trim();
      if (pk !== "" && pk !== dn && pk !== nick() && !isSyntheticAccountKey(pk, cur.id)) parts.push(pk);
    }
    const proxy = maskProxyUrl(cur.proxyUrl);
    if (proxy !== null) parts.push(`Proxy: ${proxy}`);
    return parts.join(" · ");
  };
  const quotaText = () => formatDailyQuota(acc().todayOutbound, acc().ratePolicyJson);
  const policy = () => parseRatePolicy(acc().ratePolicyJson);
  const quotaTone = (): BadgeTone => {
    const cap = policy().dailyCap;
    if (cap === null || cap <= 0) return "neutral";
    if (acc().todayOutbound >= cap) return "danger";
    if (acc().todayOutbound / cap >= 0.8) return "warning";
    return "neutral";
  };
  const health = () => parseAccountHealth(acc().healthJson, acc());
  const circuitBadgeLabel = () => {
    const h = health();
    if (!h.isCoolingDown) return "";
    return h.cooldownUntilTimeLabel
      ? `Tạm nghỉ chống chặn đến ${h.cooldownUntilTimeLabel}`
      : "Tạm nghỉ chống chặn";
  };
  const circuitTooltipText = () => {
    const h = health();
    const parts: string[] = [];
    if (h.reasonVi) parts.push(h.reasonVi);
    else if (h.reasonCode) parts.push(`Mã chống chặn: ${h.reasonCode}`);
    else parts.push("Tài khoản đang tạm nghỉ tự động để tránh bị khóa.");
    if (h.cooldownUntilTimeLabel) parts.push(`Dự kiến mở lại lúc ${h.cooldownUntilTimeLabel}.`);
    return parts.join(" ");
  };
  const reloginLabel = () => (acc().channel === "whatsapp" ? "Quét lại mã QR" : acc().channel === "telegram" ? "Đăng nhập lại" : "Kết nối lại");
  const menuPopupClass = () => (reduceMotion() ? `min-w-[230px] ${POPUP}` : `min-w-[230px] ${POPUP} ${POPUP_MOTION}`);

  return (
    <View
      testID={props.cardTestID ?? `settings-account-${acc().id}`}
      class={`gap-2.5 p-3.5 ${CARD} ${visual().needsRelogin || health().isCoolingDown ? "border-warning/45" : ""}`}
    >
      <View class="flex-row items-start gap-3">
        {/* 36px Avatar + ChannelCorner */}
        <View class="relative shrink-0 pt-0.5">
          <If when={safeAvatar() !== null}>
            <Image
              src={safeAvatar() ?? ""}
              style={{ width: 36, height: 36, objectFit: "cover" }}
              class="rounded-full border border-edge"
            />
          </If>
          <If when={safeAvatar() === null}>
            <View
              style={{ width: 36, height: 36 }}
              class={`items-center justify-center rounded-full ${tone().bg}`}
            >
              <Text class={`text-xs font-semibold ${tone().fg}`}>{initialsOf(nick())}</Text>
            </View>
          </If>
          <ChannelCorner channel={() => acc().channel} ringClass="bg-card" />
        </View>

        {/* Name, color dot, [Mặc định], metadata & status */}
        <View class="min-w-0 flex-1 gap-1">
          <View class="flex-row flex-wrap items-center gap-1.5">
            <View
              testID={`account-color-dot-${acc().id}`}
              class={`h-2.5 w-2.5 shrink-0 rounded-full ${color().dotClass}`}
            />
            <Text testID={`account-nickname-${acc().id}`} class="min-w-0 shrink truncate text-[13px] font-semibold text-ink">
              {nick()}
            </Text>
            <If when={acc().isDefault}>
              <Badge testID={`account-default-badge-${acc().id}`} label="Mặc định" tone="accent" />
            </If>
          </View>

          <If when={subline() !== ""}>
            <Text class="truncate text-xs text-ink-secondary">{subline()}</Text>
          </If>

          <View class="flex-row flex-wrap items-center gap-2 pt-0.5">
            <If when={props.extraBadge?.() !== null && props.extraBadge?.() !== undefined}>
              <Badge
                label={props.extraBadge?.()?.label ?? ""}
                tone={props.extraBadge?.()?.tone ?? "neutral"}
              />
            </If>
            <If when={visual().label !== ""}>
              <Badge
                testID={`account-status-${acc().id}`}
                label={visual().label}
                tone={visual().tone}
              />
            </If>
            <If when={canDaemon()}>
              <Badge testID={`account-quota-${acc().id}`} label={quotaText()} tone={quotaTone()} />
            </If>
            <If when={health().isCoolingDown}>
              <BaseButton
                testID={`account-circuit-badge-${acc().id}`}
                accessibilityLabel={circuitTooltipText()}
                tooltip={<Tooltip text={circuitTooltipText()} placement="top" delay={200} />}
                onPress={() => props.onEditSafety?.()}
                class={`flex-row items-center gap-1 rounded-full border border-warning/40 bg-warning/15 px-2 py-0.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out hover:bg-warning/25 ${FOCUS}`}
              >
                <Icon name="triangle-alert" size={12} class="shrink-0 tint-warning" />
                <Text class="truncate text-xs font-medium text-warning">{circuitBadgeLabel()}</Text>
              </BaseButton>
            </If>
          </View>
        </View>
      </View>

      {/* Optional localized error message */}
      <If when={(props.errorText?.() ?? null) !== null}>
        <Text testID={props.errorTestID ?? `account-error-${acc().id}`} class="text-xs text-danger">
          {props.errorText?.() ?? ""}
        </Text>
      </If>

      {/* Action bar: Primary relogin CTA when expired/disconnected + Pause/Resume + Check + ⋯ Menu */}
      <View class="flex-row flex-wrap items-center justify-end gap-1.5">
        <If when={visual().needsRelogin && props.onReconnect !== undefined}>
          <Button
            testID={props.reconnectTestID ?? `account-reconnect-${acc().id}`}
            variant="primary"
            size="sm"
            label={reloginLabel()}
            disabled={props.busy?.() === true}
            onPress={() => props.onReconnect?.()}
          />
        </If>

        <If when={!visual().needsRelogin && props.onReconnect !== undefined && props.reconnectTestID !== undefined}>
          <Button
            testID={props.reconnectTestID}
            variant="secondary"
            size="sm"
            label="Kết nối lại"
            disabled={props.busy?.() === true}
            onPress={() => props.onReconnect?.()}
          />
        </If>

        <If when={canDaemon() && props.onTogglePause !== undefined}>
          <Button
            testID={isPaused() ? `account-resume-${acc().id}` : `account-pause-${acc().id}`}
            variant="secondary"
            size="sm"
            icon={isPaused() ? "play" : "pause"}
            label={isPaused() ? "Tiếp tục" : "Tạm dừng"}
            disabled={props.busy?.() === true}
            onPress={() => props.onTogglePause?.()}
          />
        </If>

        <If when={props.onVerify !== undefined}>
          <Button
            testID={props.verifyTestID ?? `account-verify-${acc().id}`}
            variant="secondary"
            size="sm"
            label="Kiểm tra"
            disabled={props.busy?.() === true}
            onPress={() => props.onVerify?.()}
          />
        </If>

        <If when={props.onEditChannelConfig !== undefined && props.editTestID !== undefined}>
          <IconButton
            testID={props.editTestID}
            icon="pencil"
            label="Chỉnh sửa cấu hình"
            tooltip="Chỉnh sửa cấu hình"
            onPress={() => props.onEditChannelConfig?.()}
          />
        </If>

        <If when={props.onRemove !== undefined && props.deleteTestID !== undefined}>
          <IconButton
            testID={props.deleteTestID}
            icon="trash-2"
            label="Đăng xuất & Gỡ tài khoản"
            tooltip="Đăng xuất & Gỡ tài khoản"
            onPress={() => props.onRemove?.()}
          />
        </If>

        {/* Native `nsh/base` <Menu> for full multi-account actions */}
        <Menu
          placement="bottom"
          align="end"
          offset={6}
          margin={12}
          popupClass={menuPopupClass()}
          popupStyle={{ backdropFilter: BLUR_FLOAT }}
          popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
          popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
          backdropClass="bg-ink/40"
          trigger={
            <BaseButton
              testID={`account-menu-${acc().id}`}
              accessibilityLabel="Tuỳ chọn tài khoản"
              tooltip={<Tooltip text="Tuỳ chọn tài khoản" placement="top" delay={250} />}
              class={`h-7 w-7 shrink-0 items-center justify-center rounded-[8px] cursor-pointer disabled:cursor-default hover:bg-ink/6 active:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
            >
              <Icon name="ellipsis" size={16} class="tint-ink-secondary" />
            </BaseButton>
          }
        >
          <If when={canDaemon() && props.onEditMeta !== undefined}>
            <MenuItem
              testID={`account-menu-edit-meta-${acc().id}`}
              accessibilityLabel="Đổi biệt danh & màu"
              onSelect={() => props.onEditMeta?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="pencil" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">Đổi biệt danh & màu</Text>
            </MenuItem>
          </If>

          <If when={canDaemon() && props.onSetDefault !== undefined}>
            <MenuItem
              testID={`account-menu-set-default-${acc().id}`}
              disabled={acc().isDefault}
              accessibilityLabel="Đặt làm tài khoản mặc định"
              onSelect={() => props.onSetDefault?.()}
              class={`flex-row items-center gap-2.5 disabled:opacity-45 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="shield-check" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">
                {acc().isDefault ? "Đang là tài khoản mặc định" : "Đặt làm tài khoản mặc định"}
              </Text>
            </MenuItem>
          </If>

          <If when={canDaemon() && props.onEditSafety !== undefined}>
            <MenuItem
              testID={`account-menu-safety-${acc().id}`}
              accessibilityLabel="Cài đặt gửi & an toàn"
              onSelect={() => props.onEditSafety?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="settings" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">Cài đặt gửi & an toàn</Text>
            </MenuItem>
          </If>

          <If when={props.onEditChannelConfig !== undefined}>
            <MenuItem
              testID={`account-menu-config-${acc().id}`}
              accessibilityLabel="Cấu hình SMTP / IMAP"
              onSelect={() => props.onEditChannelConfig?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="mail" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">Cấu hình SMTP / IMAP</Text>
            </MenuItem>
          </If>

          <If when={props.onSyncNow !== undefined}>
            <MenuItem
              testID={`account-menu-sync-${acc().id}`}
              accessibilityLabel="Đồng bộ hộp thư ngay"
              onSelect={() => props.onSyncNow?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="refresh-cw" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">Đồng bộ hộp thư ngay</Text>
            </MenuItem>
          </If>

          <If when={props.onReconnect !== undefined}>
            <MenuItem
              testID={`account-menu-reconnect-${acc().id}`}
              accessibilityLabel="Kết nối lại / Quét lại mã QR"
              onSelect={() => props.onReconnect?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="refresh-cw" size={14} class="tint-ink-secondary" />
              <Text class="min-w-0 flex-1 text-[13px] text-ink">Kết nối lại / Quét lại mã QR</Text>
            </MenuItem>
          </If>

          <If when={props.onRemove !== undefined}>
            <MenuSeparator class="mx-1 my-1 h-px bg-edge" />
            <MenuItem
              testID={`account-menu-remove-${acc().id}`}
              destructive
              accessibilityLabel="Đăng xuất & Gỡ tài khoản"
              onSelect={() => props.onRemove?.()}
              class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
            >
              <Icon name="trash-2" size={14} class="tint-danger" />
              <Text class="min-w-0 flex-1 text-[13px] text-danger">Đăng xuất & Gỡ tài khoản</Text>
            </MenuItem>
          </If>
        </Menu>
      </View>
    </View>
  );
}
