import { effect, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Progress } from "nsh/base";
import { Badge, Button, FOCUS, Icon, Input, Modal, Tooltip } from "../../ui";
import {
  ACCOUNT_COLOR_SPECS,
  PICKABLE_ACCOUNT_COLORS,
  accountNickname,
  isSyntheticAccountKey,
  maskProxyUrl,
  normalizeAccountColor,
  parseAccountHealth,
  parseRatePolicy,
  serializeRatePolicy,
  testAccountProxy,
  updateAccountMeta,
  validateProxyUrl,
  type AccountColorTag,
  type ManagedAccount,
  type TestProxyResult,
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
            {(() => {
              const acc = props.account();
              if (!acc) return "";
              const dn = (acc.displayName ?? "").trim();
              const pk = (acc.providerAccountKey ?? "").trim();
              const identity =
                (dn !== "" && !isSyntheticAccountKey(dn, acc.id) ? dn : "") ||
                (pk !== "" && !isSyntheticAccountKey(pk, acc.id) ? pk : "") ||
                `Tài khoản #${acc.id}`;
              return `${channelLabel(acc.channel)} · ${identity}`;
            })()}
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

const QUIET_TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

/** Modal 2: Sending & anti-ban safety settings (Proxy + live test, daily/cold caps, min delay, quiet hours, Circuit Breaker status). */
export function AccountSafetyModal(props: AccountSafetyModalProps) {
  const proxyInput = signal("");
  const clearProxy = signal(false);
  const dailyCapInput = signal("");
  const coldCapInput = signal("");
  const minDelayInput = signal("");
  const quietStartInput = signal("");
  const quietEndInput = signal("");
  const saving = signal(false);
  const testingProxy = signal(false);
  const proxyTestResult = signal<TestProxyResult | null>(null);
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
    minDelayInput.set(policy.minDelaySecs !== null ? String(policy.minDelaySecs) : "");
    quietStartInput.set(policy.quietHoursStart ?? "");
    quietEndInput.set(policy.quietHoursEnd ?? "");
    proxyTestResult.set(null);
    error.set(null);
  });

  const testProxy = async () => {
    const acc = props.account();
    if (!acc || testingProxy()) return;
    const rawProxy = proxyInput().trim();
    if (rawProxy !== "") {
      const proxyErr = validateProxyUrl(rawProxy);
      if (proxyErr !== null) {
        error.set(proxyErr);
        return;
      }
    } else if (clearProxy() || !acc.proxyUrl) {
      error.set("Cần nhập địa chỉ Proxy hoặc giữ Proxy hiện tại để kiểm tra.");
      return;
    }
    error.set(null);
    proxyTestResult.set(null);
    testingProxy.set(true);
    try {
      const res = await testAccountProxy({
        id: acc.id,
        ...(rawProxy !== "" ? { proxyUrl: rawProxy } : {}),
      });
      proxyTestResult.set(res);
      notify(
        res.ok
          ? `Proxy hoạt động tốt (${res.latencyMs} ms)`
          : res.message || "Kiểm tra proxy thất bại",
        res.ok ? "success" : "warning",
      );
    } catch (e) {
      const f = report(e, { retry: () => { void testProxy(); } });
      proxyTestResult.set({
        ok: false,
        latencyMs: 0,
        scheme: "",
        maskedProxy: maskProxyUrl(rawProxy || acc.proxyUrl),
        message: f.message,
      });
    } finally {
      testingProxy.set(false);
    }
  };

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
    const rawMinDelay = minDelayInput().trim();
    let minDelaySecs: number | null = null;
    if (rawMinDelay !== "") {
      const n = Number(rawMinDelay);
      if (!Number.isInteger(n) || n < 0 || n > 3600) {
        error.set("Trễ tối thiểu giữa các tin phải là số nguyên từ 0 đến 3.600 giây.");
        return;
      }
      minDelaySecs = n;
    }
    const qStart = quietStartInput().trim();
    const qEnd = quietEndInput().trim();
    if ((qStart !== "" && qEnd === "") || (qStart === "" && qEnd !== "")) {
      error.set("Cần nhập đầy đủ cả giờ bắt đầu và giờ kết thúc yên tĩnh (HH:MM).");
      return;
    }
    if (qStart !== "" && !QUIET_TIME_RE.test(qStart)) {
      error.set("Giờ bắt đầu yên tĩnh phải đúng định dạng HH:MM (00:00–23:59).");
      return;
    }
    if (qEnd !== "" && !QUIET_TIME_RE.test(qEnd)) {
      error.set("Giờ kết thúc yên tĩnh phải đúng định dạng HH:MM (00:00–23:59).");
      return;
    }

    saving.set(true);
    error.set(null);
    try {
      const nextRateJson = serializeRatePolicy(acc.ratePolicyJson, {
        dailyCap,
        coldDailyCap,
        minDelaySecs,
        quietHoursStart: qStart === "" ? null : qStart,
        quietHoursEnd: qEnd === "" ? null : qEnd,
      });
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
  const currentPolicy = () => parseRatePolicy(props.account()?.ratePolicyJson);
  const currentHealth = () => {
    const acc = props.account();
    return parseAccountHealth(acc?.healthJson, acc);
  };
  const dailyPct = () => {
    const acc = props.account();
    const cap = currentPolicy().dailyCap;
    if (!acc || cap === null || cap <= 0) return 0;
    return Math.min(100, Math.round((Math.max(0, acc.todayOutbound) / cap) * 100));
  };
  const coldPct = () => {
    const acc = props.account();
    const cap = currentPolicy().coldDailyCap;
    if (!acc || cap === null || cap <= 0) return 0;
    return Math.min(100, Math.round((Math.max(0, acc.todayColdOutbound) / cap) * 100));
  };
  const canTestProxy = () => {
    if (testingProxy() || saving()) return false;
    if (proxyInput().trim() !== "") return true;
    return !clearProxy() && currentMaskedProxy() !== null;
  };

  return (
    <Modal
      testID="account-safety-modal"
      open={props.account() !== null}
      title="Cài đặt gửi & an toàn"
      onClose={props.onClose}
      preventClose={saving() || testingProxy()}
      class="m-auto h-[640px] max-h-full w-[560px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="min-h-0 flex-1 gap-3">
        <If when={props.account() !== null}>
          <Text class="shrink-0 text-xs text-ink-secondary">
            {`${channelLabel(props.account()?.channel)} · ${accountNickname(props.account()!)}`}
          </Text>
        </If>

        <Scroll class="min-h-0 flex-1">
          <View class="gap-3.5 pb-3 pr-1">
            {/* Today's Safety Status & Circuit Breaker Card */}
            <If when={props.account() !== null}>
              <View testID="account-safety-status-card" class="gap-2 rounded-[10px] border border-edge bg-inset p-3">
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="shield-check" size={14} class="tint-ink-secondary" />
                    <Text class="text-xs font-semibold text-ink">Trạng thái an toàn hôm nay</Text>
                  </View>
                  <Badge
                    testID="account-safety-circuit-badge"
                    label={
                      currentHealth().isCoolingDown
                        ? currentHealth().cooldownUntilTimeLabel
                          ? `Đang tạm nghỉ chống chặn đến ${currentHealth().cooldownUntilTimeLabel}`
                          : "Đang tạm nghỉ chống chặn"
                        : "Bình thường"
                    }
                    tone={currentHealth().isCoolingDown ? "warning" : "success"}
                  />
                </View>

                {/* Quota summary */}
                <View class="flex-row gap-3">
                  <View class="min-w-0 flex-1 gap-1">
                    <View class="flex-row items-center justify-between gap-1">
                      <Text class="text-[11px] text-ink-secondary">Tổng tin hôm nay</Text>
                      <Text testID="account-safety-today-outbound" class="text-xs font-semibold tabular-nums text-ink">
                        {currentPolicy().dailyCap !== null
                          ? `${props.account()?.todayOutbound ?? 0}/${currentPolicy().dailyCap} tin`
                          : `${props.account()?.todayOutbound ?? 0} tin`}
                      </Text>
                    </View>
                    <If when={currentPolicy().dailyCap !== null}>
                      <Progress
                        value={dailyPct()}
                        accessibilityLabel="Tiến độ giới hạn tin hôm nay"
                        trackClass="h-1.5 rounded-full bg-ink/10"
                        indicatorClass={`h-1.5 rounded-full ${dailyPct() >= 90 ? "bg-warning" : "bg-accent"}`}
                      />
                    </If>
                  </View>
                  <View class="min-w-0 flex-1 gap-1">
                    <View class="flex-row items-center justify-between gap-1">
                      <Text class="text-[11px] text-ink-secondary">Tin lạnh hôm nay</Text>
                      <Text testID="account-safety-today-cold" class="text-xs font-semibold tabular-nums text-ink">
                        {currentPolicy().coldDailyCap !== null
                          ? `${props.account()?.todayColdOutbound ?? 0}/${currentPolicy().coldDailyCap} tin lạnh`
                          : `${props.account()?.todayColdOutbound ?? 0} tin lạnh`}
                      </Text>
                    </View>
                    <If when={currentPolicy().coldDailyCap !== null}>
                      <Progress
                        value={coldPct()}
                        accessibilityLabel="Tiến độ giới hạn tin lạnh hôm nay"
                        trackClass="h-1.5 rounded-full bg-ink/10"
                        indicatorClass={`h-1.5 rounded-full ${coldPct() >= 90 ? "bg-warning" : "bg-success"}`}
                      />
                    </If>
                  </View>
                </View>

                <If when={currentHealth().isCoolingDown}>
                  <View
                    testID="account-safety-circuit-reason"
                    class="flex-row items-start gap-2 rounded-[8px] border border-warning/35 bg-warning/10 px-2.5 py-2"
                  >
                    <Icon name="triangle-alert" size={14} class="mt-0.5 shrink-0 tint-warning" />
                    <Text class="min-w-0 flex-1 text-xs text-warning">
                      {currentHealth().reasonVi ??
                        (currentHealth().reasonCode
                          ? `Kích hoạt chống chặn (${currentHealth().reasonCode}).`
                          : "Tài khoản đang tạm nghỉ tự động để bảo vệ chống khóa.")}
                    </Text>
                  </View>
                </If>
              </View>
            </If>

            {/* Per-Account Proxy + Test Proxy */}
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
                      proxyTestResult.set(null);
                    }}
                  />
                </View>
              </If>
              <If when={clearProxy()}>
                <Text testID="account-safety-proxy-cleared" class="text-xs text-warning">
                  Proxy sẽ bị gỡ khi bạn bấm Lưu.
                </Text>
              </If>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <Input
                    testID="account-safety-proxy-input"
                    value={proxyInput()}
                    placeholder="socks5://user:pass@host:1080 hoặc http://host:8080"
                    onValue={(v) => {
                      proxyInput.set(v);
                      proxyTestResult.set(null);
                      if (v.trim() !== "") clearProxy.set(false);
                    }}
                  />
                </View>
                <Button
                  testID="account-safety-test-proxy"
                  variant="secondary"
                  size="sm"
                  icon="globe"
                  tooltip="Kiểm tra kết nối & độ trễ Proxy"
                  label={testingProxy() ? "Đang kiểm tra…" : "Kiểm tra proxy"}
                  disabled={!canTestProxy()}
                  onPress={() => { void testProxy(); }}
                />
              </View>
              <If when={proxyTestResult() !== null}>
                <View
                  testID="account-safety-proxy-result"
                  class={`flex-row items-center gap-2 rounded-[8px] border px-2.5 py-1.5 ${
                    proxyTestResult()?.ok
                      ? "border-success/35 bg-success/10"
                      : "border-danger/35 bg-danger/10"
                  }`}
                >
                  <Icon
                    name={proxyTestResult()?.ok ? "circle-check" : "circle-alert"}
                    size={14}
                    class={proxyTestResult()?.ok ? "shrink-0 tint-success" : "shrink-0 tint-danger"}
                  />
                  <Text
                    class={`min-w-0 flex-1 text-xs font-medium ${
                      proxyTestResult()?.ok ? "text-success" : "text-danger"
                    }`}
                  >
                    {proxyTestResult()?.ok
                      ? `${proxyTestResult()?.message ?? "Kết nối proxy thành công"}${
                          (proxyTestResult()?.latencyMs ?? 0) > 0 && !(proxyTestResult()?.message ?? "").includes("ms")
                            ? ` · ${proxyTestResult()?.latencyMs} ms`
                            : ""
                        }`
                      : (proxyTestResult()?.message ?? "Không kết nối được tới proxy.")}
                  </Text>
                </View>
              </If>
              <Text class="text-[11px] text-ink-tertiary">
                Mật khẩu proxy luôn được ẩn khi hiển thị lại để bảo mật.
              </Text>
            </View>

            {/* Daily Cap & Cold Cap */}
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

            {/* Min Delay & Quiet Hours */}
            <View class="flex-row gap-2">
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">Trễ tối thiểu giữa các tin (giây)</Text>
                <Input
                  testID="account-safety-min-delay"
                  value={minDelayInput()}
                  placeholder="Ví dụ: 8"
                  onValue={(v) => minDelayInput.set(v)}
                />
              </View>
              <View class="min-w-0 flex-1 gap-1.5">
                <Text class="text-xs font-medium text-ink-secondary">Giờ yên tĩnh (từ – đến)</Text>
                <View class="flex-row items-center gap-1.5">
                  <View class="min-w-0 flex-1">
                    <Input
                      testID="account-safety-quiet-start"
                      value={quietStartInput()}
                      placeholder="22:00"
                      onValue={(v) => quietStartInput.set(v)}
                    />
                  </View>
                  <Text class="text-xs text-ink-tertiary">–</Text>
                  <View class="min-w-0 flex-1">
                    <Input
                      testID="account-safety-quiet-end"
                      value={quietEndInput()}
                      placeholder="07:30"
                      onValue={(v) => quietEndInput.set(v)}
                    />
                  </View>
                </View>
              </View>
            </View>
          </View>
        </Scroll>

        <If when={error() !== null}>
          <Text testID="account-safety-error" class="shrink-0 text-[13px] text-danger">{error() ?? ""}</Text>
        </If>

        <View class="shrink-0 flex-row justify-end gap-2 border-t border-edge pt-2.5">
          <Button testID="account-safety-cancel" variant="ghost" label="Huỷ" disabled={saving() || testingProxy()} onPress={props.onClose} />
          <Button
            testID="account-safety-save"
            variant="primary"
            label={saving() ? "Đang lưu…" : "Lưu cài đặt"}
            disabled={saving() || testingProxy()}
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
