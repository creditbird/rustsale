import { effect, signal, Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { Button, FOCUS, Icon, Input, Modal, Tooltip } from "../../ui";
import {
  ACCOUNT_COLOR_SPECS,
  PICKABLE_ACCOUNT_COLORS,
  accountNickname,
  maskProxyUrl,
  normalizeAccountColor,
  parseRatePolicy,
  serializeRatePolicy,
  updateAccountMeta,
  validateProxyUrl,
  type AccountColorTag,
  type ManagedAccount,
} from "../../stores/accounts";
import { channelLabel } from "../../stores/channelRegistry";
import { notify, report } from "../../stores/toast";

/** Shared 6-color semantic dot picker (0 raw hex, uses `theme.json` tokens). */
export function AccountColorPicker(props: {
  value: () => AccountColorTag;
  onChange: (color: AccountColorTag) => void;
  testIDPrefix?: string;
}) {
  const prefix = () => props.testIDPrefix ?? "account-color";
  return (
    <View testID={`${prefix()}-picker`} class="flex-row flex-wrap items-center gap-2">
      <Each of={PICKABLE_ACCOUNT_COLORS} key={(c) => c}>
        {(c) => {
          const spec = () => ACCOUNT_COLOR_SPECS[c()];
          const chosen = () => props.value() === c();
          return (
            <BaseButton
              testID={`${prefix()}-${c()}`}
              selected={chosen()}
              accessibilityLabel={`Màu ${spec().label}${chosen() ? " (đang chọn)" : ""}`}
              tooltip={<Tooltip text={spec().label} placement="top" delay={250} />}
              onPress={() => props.onChange(c())}
              class={`h-8 w-8 items-center justify-center rounded-full border cursor-pointer disabled:cursor-default transition duration-150 ease-out active:scale-[0.95] motion-reduce:active:scale-100 ${FOCUS} ${chosen() ? "border-ink bg-ink/8" : "border-edge bg-inset hover:border-hairline"}`}
            >
              <View class={`h-5 w-5 items-center justify-center rounded-full ${spec().dotClass}`}>
                <If when={chosen()}>
                  <Icon name="check" size={12} class="tint-app" />
                </If>
              </View>
            </BaseButton>
          );
        }}
      </Each>
    </View>
  );
}

export interface AccountNicknameColorModalProps {
  account: () => ManagedAccount | null;
  onClose: () => void;
  onSaved?: (updated: ManagedAccount) => void;
}

/** Modal 1: Rename account nickname (`label`) & pick one of 6 semantic color tags (`accounts.updateMeta`). */
export function AccountNicknameColorModal(props: AccountNicknameColorModalProps) {
  const nickname = signal("");
  const color = signal<AccountColorTag>("slate");
  const saving = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    const acc = props.account();
    if (!acc) return;
    nickname.set(acc.label ?? acc.displayName ?? "");
    color.set(normalizeAccountColor(acc.colorTag));
    error.set(null);
  });

  const save = async () => {
    const acc = props.account();
    if (!acc || saving()) return;
    const trimmed = nickname().trim();
    if (trimmed.length > 128) {
      error.set("Biệt danh tối đa 128 ký tự.");
      return;
    }
    saving.set(true);
    error.set(null);
    try {
      const updated = await updateAccountMeta({
        id: acc.id,
        label: trimmed === "" ? null : trimmed,
        colorTag: color(),
      });
      notify("Đã cập nhật biệt danh & màu định danh", "success");
      if (updated) props.onSaved?.(updated);
      props.onClose();
    } catch (e) {
      const f = report(e, { retry: () => { void save(); } });
      error.set(f.message);
    } finally {
      saving.set(false);
    }
  };

  return (
    <Modal
      testID="account-meta-modal"
      open={props.account() !== null}
      title="Đổi biệt danh & màu định danh"
      onClose={props.onClose}
      preventClose={saving()}
    >
      <View class="gap-3">
        <If when={props.account() !== null}>
          <Text class="text-xs text-ink-secondary">
            {`${channelLabel(props.account()?.channel)} · ${props.account()?.displayName || props.account()?.providerAccountKey || ""}`}
          </Text>
        </If>
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">Biệt danh hiển thị trong Hộp thư</Text>
          <Input
            testID="account-meta-label-input"
            autoFocus
            value={nickname()}
            placeholder="Ví dụ: Sales 01, Cá nhân, CSKH…"
            onValue={(v) => nickname.set(v)}
            onSubmit={() => { void save(); }}
          />
        </View>
        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">Màu định danh</Text>
          <AccountColorPicker value={color} onChange={(c) => color.set(c)} testIDPrefix="account-meta-color" />
        </View>
        <If when={error() !== null}>
          <Text testID="account-meta-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
        </If>
        <View class="flex-row justify-end gap-2 pt-1">
          <Button testID="account-meta-cancel" variant="ghost" label="Huỷ" disabled={saving()} onPress={props.onClose} />
          <Button
            testID="account-meta-save"
            variant="primary"
            label={saving() ? "Đang lưu…" : "Lưu thay đổi"}
            disabled={saving()}
            onPress={() => { void save(); }}
          />
        </View>
      </View>
    </Modal>
  );
}

export interface AccountSafetyModalProps {
  account: () => ManagedAccount | null;
  onClose: () => void;
  onSaved?: (updated: ManagedAccount) => void;
}

/** Modal 2: Sending & anti-ban safety settings (`proxyUrl`, daily cap in `ratePolicyJson`). */
export function AccountSafetyModal(props: AccountSafetyModalProps) {
  const proxyInput = signal("");
  const clearProxy = signal(false);
  const dailyCapInput = signal("");
  const coldCapInput = signal("");
  const saving = signal(false);
  const error = signal<string | null>(null);

  effect(() => {
    const acc = props.account();
    if (!acc) return;
    // Backend returns masked proxy URLs (credentials stripped); show current masked value as hint and leave input clean unless edited.
    proxyInput.set("");
    clearProxy.set(false);
    const policy = parseRatePolicy(acc.ratePolicyJson);
    dailyCapInput.set(policy.dailyCap !== null ? String(policy.dailyCap) : "");
    coldCapInput.set(policy.coldDailyCap !== null ? String(policy.coldDailyCap) : "");
    error.set(null);
  });

  const save = async () => {
    const acc = props.account();
    if (!acc || saving()) return;
    const rawProxy = proxyInput().trim();
    if (!clearProxy() && rawProxy !== "") {
      const proxyErr = validateProxyUrl(rawProxy);
      if (proxyErr !== null) {
        error.set(proxyErr);
        return;
      }
    }
    const rawCap = dailyCapInput().trim();
    let dailyCap: number | null = null;
    if (rawCap !== "") {
      const n = Number(rawCap);
      if (!Number.isInteger(n) || n < 1 || n > 100000) {
        error.set("Giới hạn tin/ngày phải là số nguyên từ 1 đến 100.000.");
        return;
      }
      dailyCap = n;
    }
    const rawCold = coldCapInput().trim();
    let coldDailyCap: number | null = null;
    if (rawCold !== "") {
      const n = Number(rawCold);
      if (!Number.isInteger(n) || n < 1 || n > 100000) {
        error.set("Giới hạn tin lạnh/ngày phải là số nguyên từ 1 đến 100.000.");
        return;
      }
      coldDailyCap = n;
    }
    saving.set(true);
    error.set(null);
    try {
      const nextRateJson = serializeRatePolicy(acc.ratePolicyJson, { dailyCap, coldDailyCap });
      const patch: { id: number; proxyUrl?: string | null; ratePolicyJson: string } = {
        id: acc.id,
        ratePolicyJson: nextRateJson,
      };
      if (clearProxy()) patch.proxyUrl = null;
      else if (rawProxy !== "") patch.proxyUrl = rawProxy;
      const updated = await updateAccountMeta(patch);
      notify("Đã lưu cài đặt gửi & an toàn", "success");
      if (updated) props.onSaved?.(updated);
      props.onClose();
    } catch (e) {
      const f = report(e, { retry: () => { void save(); } });
      error.set(f.message);
    } finally {
      saving.set(false);
    }
  };

  const currentMaskedProxy = () => maskProxyUrl(props.account()?.proxyUrl);

  return (
    <Modal
      testID="account-safety-modal"
      open={props.account() !== null}
      title="Cài đặt gửi & an toàn"
      onClose={props.onClose}
      preventClose={saving()}
    >
      <View class="gap-3">
        <If when={props.account() !== null}>
          <Text class="text-xs text-ink-secondary">
            {`${channelLabel(props.account()?.channel)} · ${accountNickname(props.account()!)}`}
          </Text>
        </If>

        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">Proxy riêng cho tài khoản (tuỳ chọn)</Text>
          <If when={currentMaskedProxy() !== null && !clearProxy()}>
            <View class="flex-row items-center justify-between gap-2 rounded-[8px] border border-edge bg-inset px-2.5 py-1.5">
              <Text testID="account-safety-current-proxy" class="min-w-0 flex-1 truncate font-mono text-xs text-ink-secondary">
                {`Hiện tại: ${currentMaskedProxy() ?? ""}`}
              </Text>
              <Button
                testID="account-safety-clear-proxy"
                variant="ghost"
                size="sm"
                label="Gỡ proxy"
                onPress={() => {
                  clearProxy.set(true);
                  proxyInput.set("");
                }}
              />
            </View>
          </If>
          <If when={clearProxy()}>
            <Text testID="account-safety-proxy-cleared" class="text-xs text-warning">
              Proxy sẽ bị gỡ khi bạn bấm Lưu.
            </Text>
          </If>
          <Input
            testID="account-safety-proxy-input"
            value={proxyInput()}
            placeholder="socks5://user:pass@host:1080 hoặc http://host:8080"
            onValue={(v) => {
              proxyInput.set(v);
              if (v.trim() !== "") clearProxy.set(false);
            }}
          />
          <Text class="text-[11px] text-ink-tertiary">
            Mật khẩu proxy luôn được ẩn khi hiển thị lại để bảo mật.
          </Text>
        </View>

        <View class="flex-row gap-2">
          <View class="min-w-0 flex-1 gap-1.5">
            <Text class="text-xs font-medium text-ink-secondary">Giới hạn tin / ngày</Text>
            <Input
              testID="account-safety-daily-cap"
              value={dailyCapInput()}
              placeholder="Ví dụ: 50 (trống = không giới hạn)"
              onValue={(v) => dailyCapInput.set(v)}
            />
          </View>
          <View class="min-w-0 flex-1 gap-1.5">
            <Text class="text-xs font-medium text-ink-secondary">Giới hạn tin lạnh / ngày</Text>
            <Input
              testID="account-safety-cold-cap"
              value={coldCapInput()}
              placeholder="Ví dụ: 20"
              onValue={(v) => coldCapInput.set(v)}
            />
          </View>
        </View>

        <If when={error() !== null}>
          <Text testID="account-safety-error" class="text-[13px] text-danger">{error() ?? ""}</Text>
        </If>

        <View class="flex-row justify-end gap-2 pt-1">
          <Button testID="account-safety-cancel" variant="ghost" label="Huỷ" disabled={saving()} onPress={props.onClose} />
          <Button
            testID="account-safety-save"
            variant="primary"
            label={saving() ? "Đang lưu…" : "Lưu cài đặt"}
            disabled={saving()}
            onPress={() => { void save(); }}
          />
        </View>
      </View>
    </Modal>
  );
}

export interface AccountPostLoginModalProps {
  target: () => { id: number; channel: string; defaultLabel: string } | null;
  onClose: () => void;
  onDone?: () => void;
}

/**
 * Modal 3: 1-tap post-login step right after Zalo/WhatsApp/Telegram login succeeds (RFC §4.2).
 * Pre-filled with displayName/phone so 1 click on "Hoàn tất" saves nickname & color tag cleanly.
 */
export function AccountPostLoginModal(props: AccountPostLoginModalProps) {
  const nickname = signal("");
  const color = signal<AccountColorTag>("blue");
  const saving = signal(false);

  effect(() => {
    const t = props.target();
    if (!t) return;
    nickname.set(t.defaultLabel);
    const defaultByChannel: Record<string, AccountColorTag> = {
      zalo: "blue",
      whatsapp: "emerald",
      telegram: "violet",
      email: "amber",
      messenger: "violet",
    };
    color.set(defaultByChannel[t.channel] ?? "blue");
  });

  const finish = async () => {
    const t = props.target();
    if (!t || saving()) return;
    saving.set(true);
    try {
      const trimmed = nickname().trim();
      await updateAccountMeta({
        id: t.id,
        label: trimmed === "" ? null : trimmed,
        colorTag: color(),
      });
      notify("Đã hoàn tất thiết lập tài khoản", "success");
      props.onDone?.();
    } catch {
      // Login itself already succeeded; non-fatal if metadata save fails on an older daemon stub.
    } finally {
      saving.set(false);
      props.onClose();
    }
  };

  return (
    <If when={props.target() !== null}>
      <View
        testID="account-post-login-card"
        class="gap-2.5 rounded-[12px] border border-accent/35 bg-accent/6 p-3.5"
      >
        <View class="flex-row items-center justify-between gap-2">
          <View class="min-w-0 flex-1 gap-0.5">
            <Text class="text-[13px] font-semibold text-ink">
              Đặt nhanh biệt danh & màu cho tài khoản mới
            </Text>
            <Text class="text-xs text-ink-secondary">
              Giúp phân biệt nhanh trong Hộp thư và tránh gửi nhầm tài khoản (1 bấm Hoàn tất).
            </Text>
          </View>
        </View>
        <View class="flex-row flex-wrap items-center gap-2.5">
          <View class="min-w-[200px] flex-1">
            <Input
              testID="account-post-login-label"
              value={nickname()}
              placeholder="Biệt danh (vd: Sales 01, Cá nhân)"
              onValue={(v) => nickname.set(v)}
              onSubmit={() => { void finish(); }}
            />
          </View>
          <AccountColorPicker value={color} onChange={(c) => color.set(c)} testIDPrefix="account-post-login-color" />
        </View>
        <View class="flex-row justify-end gap-2">
          <Button testID="account-post-login-skip" variant="ghost" size="sm" label="Để sau" disabled={saving()} onPress={props.onClose} />
          <Button
            testID="account-post-login-done"
            variant="primary"
            size="sm"
            label={saving() ? "Đang lưu…" : "Hoàn tất"}
            disabled={saving()}
            onPress={() => { void finish(); }}
          />
        </View>
      </View>
    </If>
  );
}
