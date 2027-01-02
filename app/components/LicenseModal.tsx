import { Image, Scroll, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { Badge, Button, CARD, FOCUS, Icon, IconButton, Input, Modal, Tabs } from "../ui";
import {
  cancelGoogleLicenseSignIn,
  closeLicenseModal,
  copyGoogleAuthUrl,
  copyLicenseHwid,
  copyPaymentMemo,
  createLicensePayment,
  formatLicenseDate,
  formatVnd,
  licenseConfigured,
  licenseCopiedGoogleUrl,
  licenseCopiedHwid,
  licenseCopiedMemo,
  licenseDevices,
  licenseError,
  licenseGoogleAuthPending,
  licenseGoogleAuthUrl,
  licenseHwInfo,
  licenseLoading,
  licenseModalOpen,
  licensePlans,
  licensePolling,
  licensePreventClose,
  licenseSelectedPlan,
  licenseSuccess,
  licenseTab,
  licenseTransaction,
  licenseUser,
  licenseVerification,
  logoutLicense,
  refreshLicenseVerification,
  registerLicense,
  resetLicensePayment,
  revokeLicenseDevice,
  selectLicensePlan,
  signInLicense,
  signInLicenseWithGoogle,
  transferMemoFor,
  type LicenseTab,
} from "../stores/license";

const TABS: { id: LicenseTab; label: string }[] = [
  { id: "status", label: "Trạng thái" },
  { id: "devices", label: "Thiết bị" },
  { id: "upgrade", label: "Nâng cấp / Thanh toán" },
  { id: "auth", label: "Tài khoản" },
];

function isConnectionError(): boolean {
  return licenseVerification()?.reason === "error";
}

function invalidReasonTitle(): string {
  const v = licenseVerification();
  if (!v) return "Bản quyền chưa được xác thực";
  if (v.reason === "error") return "Không thể kết nối máy chủ xác thực bản quyền";
  if (v.reason === "subscription_expired") return "Gói bản quyền đã hết hạn";
  if (v.reason === "device_limit_exceeded") {
    return `Đã vượt giới hạn thiết bị (${v.current_devices ?? 0}/${v.max_devices ?? 0} thiết bị)`;
  }
  if (v.reason === "device_blocked") return "Thiết bị này đã bị khoá";
  if (v.reason === "unauthenticated") return "Chưa đăng nhập tài khoản bản quyền";
  if (v.reason === "unconfigured") return "Chưa cấu hình máy chủ bản quyền";
  return "Bản quyền chưa được xác thực";
}

function selectedPlanLabel(): string {
  const plan = licensePlans().find((p) => p.id === licenseSelectedPlan());
  if (!plan) return "Tạo đơn thanh toán";
  return `Tạo đơn thanh toán (${plan.name} - ${formatVnd(plan.price)})`;
}

function activeTransactionPlanName(): string {
  const tx = licenseTransaction();
  if (!tx) return "";
  const plan = licensePlans().find((p) => p.id === tx.plan_id);
  return plan?.name ?? tx.plan_id.toUpperCase();
}

/** Modal for License & HWID management, subscription upgrade, payment polling and startup gate (UI-46). */
export function LicenseModal() {
  const authEmail = signal("");
  const authPassword = signal("");
  const isRegisterMode = signal(false);
  const confirmRevokeId = signal<string | null>(null);

  const submitAuth = async () => {
    if (licenseLoading()) return;
    if (isRegisterMode()) {
      const ok = await registerLicense(authEmail(), authPassword());
      if (ok) {
        isRegisterMode.set(false);
        authPassword.set("");
      }
    } else {
      await signInLicense(authEmail(), authPassword());
      authPassword.set("");
    }
  };

  const confirmRevoke = async (deviceId: string) => {
    confirmRevokeId.set(null);
    await revokeLicenseDevice(deviceId);
  };

  return (
    <Modal
      testID="license-modal"
      open={licenseModalOpen()}
      title="Bản quyền & Quản lý HWID"
      preventClose={licensePreventClose()}
      onClose={closeLicenseModal}
      class="m-auto h-[560px] max-h-full w-[640px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="min-h-0 flex-1 gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-xs text-ink-secondary">
            Quản lý Hardware ID, thiết bị và gói bản quyền RSale
          </Text>
          <If when={licensePreventClose()}>
            <View testID="license-gate-badge">
              <Badge
                label={isConnectionError() ? "Lỗi kết nối" : "Cần kích hoạt"}
                tone="warning"
              />
            </View>
          </If>
          <If when={!licensePreventClose()}>
            <IconButton
              testID="license-close"
              icon="x"
              label="Đóng"
              onPress={closeLicenseModal}
            />
          </If>
        </View>

        <Tabs
          label="Mục bản quyền"
          value={licenseTab()}
          onValue={(id) => licenseTab.set(id as LicenseTab)}
          items={TABS.map((t) => ({
            id: t.id,
            testID: `license-tab-${t.id}`,
            label: t.id === "devices" ? `${t.label} (${licenseDevices().length})` : t.label,
          }))}
        />

        <Scroll class="min-h-0 flex-1">
          <View class="gap-3 pr-1">
            <If when={licensePreventClose()}>
              <View
                testID="license-gate-banner"
                class="gap-2 rounded-[8px] border border-warning/30 bg-warning/10 p-3"
              >
                <View class="flex-row items-center justify-between gap-3">
                  <View class="min-w-0 flex-1 gap-1">
                    <Text class="text-xs font-semibold text-warning">
                      {isConnectionError()
                        ? "Không thể kết nối máy chủ xác thực bản quyền"
                        : "Yêu cầu đăng nhập & kích hoạt bản quyền"}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      {isConnectionError()
                        ? "Vui lòng kiểm tra kết nối mạng và thử lại."
                        : "Vui lòng đăng nhập hoặc gia hạn gói thiết bị để tiếp tục sử dụng RSale."}
                    </Text>
                  </View>
                  <If when={isConnectionError()}>
                    <Button
                      testID="license-gate-recheck"
                      size="sm"
                      variant="primary"
                      label={licenseLoading() ? "Đang kiểm tra…" : "Kiểm tra lại"}
                      disabled={licenseLoading()}
                      onPress={() => { void refreshLicenseVerification(); }}
                    />
                  </If>
                </View>
              </View>
            </If>

            <If when={!licenseConfigured()}>
              <View
                testID="license-unconfigured-banner"
                class="gap-1 rounded-[8px] bg-inset p-3"
              >
                <Text class="text-xs font-medium text-ink">
                  Chưa cấu hình máy chủ bản quyền trong bản dựng này.
                </Text>
                <Text class="text-xs text-ink-secondary">
                  Bạn vẫn có thể xem và sao chép HWID của thiết bị này bên dưới.
                </Text>
              </View>
            </If>

            <If when={licenseError() !== null}>
              <View
                testID="license-error"
                class="rounded-[8px] border border-danger/30 bg-danger/10 p-3"
              >
                <Text class="text-xs text-danger">{licenseError() ?? ""}</Text>
              </View>
            </If>

            <If when={licenseSuccess() !== null}>
              <View
                testID="license-success"
                class="rounded-[8px] border border-success/30 bg-success/10 p-3"
              >
                <Text class="text-xs text-success">{licenseSuccess() ?? ""}</Text>
              </View>
            </If>

            {/* TAB: STATUS */}
            <If when={licenseTab() === "status"}>
              <View class="gap-3">
                <View class="gap-2 rounded-[8px] bg-inset p-3">
                  <View class="flex-row items-center justify-between gap-2">
                    <Text class="text-xs font-medium text-ink-secondary">
                      Hardware ID (HWID)
                    </Text>
                    <IconButton
                      testID="license-copy-hwid"
                      icon={licenseCopiedHwid() ? "check" : "copy"}
                      label={licenseCopiedHwid() ? "Đã sao chép HWID" : "Sao chép HWID"}
                      disabled={licenseHwInfo() === null}
                      onPress={() => { void copyLicenseHwid(); }}
                    />
                  </View>
                  <View class="rounded-[6px] bg-app px-3 py-2">
                    <Text testID="license-hwid-value" class="font-mono text-[13px] font-semibold text-ink">
                      {licenseHwInfo()?.hardware_id ?? "Đang tải HWID…"}
                    </Text>
                  </View>
                  <View class="flex-row flex-wrap gap-4">
                    <Text class="text-xs text-ink-secondary">
                      {`Tên máy: ${licenseHwInfo()?.hostname ?? "—"}`}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      {`Hệ điều hành: ${licenseHwInfo()?.os_info ?? "—"}`}
                    </Text>
                  </View>
                </View>

                <If when={licenseVerification() !== null && licenseVerification()?.allowed === true}>
                  <View
                    testID="license-status-valid"
                    class="gap-2 rounded-[8px] border border-success/30 bg-success/10 p-3"
                  >
                    <Text class="text-[13px] font-semibold text-success">
                      Bản quyền hợp lệ — Đã cấp quyền truy cập
                    </Text>
                    <View class="gap-1 border-t-[0.5px] border-success/20 pt-2">
                      <Text class="text-xs text-ink">
                        {`Gói hiện tại: ${(licenseVerification()?.plan_id ?? "—").toUpperCase()}`}
                      </Text>
                      <Text class="text-xs text-ink">
                        {`Hiệu lực đến: ${formatLicenseDate(licenseVerification()?.expires_at)}`}
                      </Text>
                      <Text class="text-xs text-ink">
                        {`Số thiết bị tối đa: ${licenseVerification()?.max_devices ?? 0} thiết bị`}
                      </Text>
                    </View>
                  </View>
                </If>

                <If when={licenseVerification() !== null && licenseVerification()?.allowed === false && licenseConfigured()}>
                  <View
                    testID="license-status-invalid"
                    class="gap-1 rounded-[8px] border border-warning/30 bg-warning/10 p-3"
                  >
                    <Text class="text-[13px] font-semibold text-warning">
                      {invalidReasonTitle()}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      {isConnectionError()
                        ? "Vui lòng kiểm tra kết nối mạng và bấm Kiểm tra lại."
                        : "Vui lòng đăng nhập, gia hạn gói bản quyền hoặc thu hồi thiết bị cũ trong tab Thiết bị."}
                    </Text>
                  </View>
                </If>

                <View class="flex-row justify-end">
                  <Button
                    testID="license-recheck"
                    size="sm"
                    variant="primary"
                    label={licenseLoading() ? "Đang kiểm tra…" : "Kiểm tra lại"}
                    disabled={licenseLoading()}
                    onPress={() => { void refreshLicenseVerification(); }}
                  />
                </View>
              </View>
            </If>

            {/* TAB: DEVICES */}
            <If when={licenseTab() === "devices"}>
              <View class="gap-2.5">
                <Text class="text-xs text-ink-secondary">
                  Danh sách thiết bị đang liên kết với tài khoản này:
                </Text>
                <If when={licenseDevices().length === 0}>
                  <View testID="license-devices-empty" class="items-center py-8">
                    <Text class="text-center text-[13px] text-ink-secondary">
                      Chưa có thiết bị nào được đăng ký.
                    </Text>
                  </View>
                </If>
                <Each of={licenseDevices()} key={(d) => d.id}>
                  {(dev) => (
                    <View
                      testID={`license-device-${dev().id}`}
                      class={`gap-2 p-3 ${CARD}`}
                    >
                      <View class="flex-row items-center justify-between gap-2">
                        <View class="min-w-0 flex-1 gap-0.5">
                          <View class="flex-row items-center gap-2">
                            <Text class="min-w-0 truncate text-xs font-semibold text-ink">
                              {dev().device_name}
                            </Text>
                            <If when={licenseHwInfo()?.hardware_id === dev().hardware_id}>
                              <Badge label="Thiết bị hiện tại" tone="success" />
                            </If>
                          </View>
                          <Text class="truncate font-mono text-xs text-ink-secondary">
                            {dev().hardware_id}
                          </Text>
                          <Text class="text-xs text-ink-secondary">
                            {`Hoạt động gần nhất: ${formatLicenseDate(dev().last_active)}`}
                          </Text>
                        </View>

                        <If when={confirmRevokeId() !== dev().id}>
                          <Button
                            testID={`license-revoke-${dev().id}`}
                            size="sm"
                            variant="destructive"
                            label="Thu hồi"
                            disabled={licenseLoading()}
                            onPress={() => confirmRevokeId.set(dev().id)}
                          />
                        </If>
                        <If when={confirmRevokeId() === dev().id}>
                          <View class="flex-row gap-1.5">
                            <Button
                              testID={`license-cancel-revoke-${dev().id}`}
                              size="sm"
                              variant="ghost"
                              label="Huỷ"
                              autoFocus
                              onPress={() => confirmRevokeId.set(null)}
                            />
                            <Button
                              testID={`license-confirm-revoke-${dev().id}`}
                              size="sm"
                              variant="destructive"
                              label="Xác nhận thu hồi"
                              disabled={licenseLoading()}
                              onPress={() => { void confirmRevoke(dev().id); }}
                            />
                          </View>
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* TAB: UPGRADE / PAYMENT */}
            <If when={licenseTab() === "upgrade"}>
              <View class="gap-3">
                <View class="flex-row flex-wrap gap-2">
                  <Each of={licensePlans()} key={(p) => p.id}>
                    {(plan) => (
                      <Base
                        selected={licenseSelectedPlan() === plan().id}
                        testID={`license-plan-${plan().id}`}
                        accessibilityLabel={plan().name}
                        disabled={licenseLoading()}
                        onPress={() => selectLicensePlan(plan().id)}
                        class={`group min-w-0 flex-1 gap-1 p-3 cursor-pointer disabled:cursor-default ${CARD} transition duration-150 ease-out hover:bg-ink/6 active:bg-ink/8 active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100 selected:border-ink selected:bg-ink/8 ${FOCUS}`}
                      >
                        <Text class="text-[13px] font-semibold text-ink">
                          {plan().name}
                        </Text>
                        <Text class="text-[13px] font-semibold text-ink">
                          {`${formatVnd(plan().price)} / ${plan().duration_days} ngày`}
                        </Text>
                        <Text class="text-xs text-ink-secondary">
                          {plan().description}
                        </Text>
                      </Base>
                    )}
                  </Each>
                </View>

                <If when={licenseTransaction() === null}>
                  <Button
                    testID="license-create-payment"
                    variant="primary"
                    label={selectedPlanLabel()}
                    disabled={licenseLoading() || !licenseConfigured()}
                    onPress={() => { void createLicensePayment(); }}
                  />
                </If>

                <If when={licenseTransaction() !== null}>
                  <View
                    testID="license-payment-panel"
                    class="items-center gap-2.5 rounded-[8px] bg-inset p-3"
                  >
                    <Text class="text-xs font-semibold text-ink">
                      {`Quét mã QR để thanh toán (${activeTransactionPlanName()})`}
                    </Text>

                    <If when={Boolean(licenseTransaction()?.qr_code_url)}>
                      <Image
                        testID="license-payment-qr"
                        src={licenseTransaction()?.qr_code_url ?? ""}
                        class="h-40 w-40 rounded-[8px] border border-edge bg-qr-plate p-3"
                      />
                    </If>

                    <View class="w-full gap-1.5 rounded-[8px] bg-app p-3">
                      <Text testID="license-order-code" class="font-mono text-xs text-ink">
                        {`Mã đơn: ${licenseTransaction()?.order_code ?? ""}`}
                      </Text>
                      <Text class="text-xs font-semibold text-ink">
                        {`Số tiền: ${formatVnd(licenseTransaction()?.amount ?? 0)}`}
                      </Text>
                      <View class="flex-row items-center justify-between gap-2 pt-1">
                        <Text testID="license-transfer-memo" class="font-mono text-xs text-ink">
                          {`Nội dung CK: ${transferMemoFor(licenseTransaction()?.order_code ?? 0)}`}
                        </Text>
                        <IconButton
                          testID="license-copy-memo"
                          icon={licenseCopiedMemo() ? "check" : "copy"}
                          label={licenseCopiedMemo() ? "Đã sao chép nội dung CK" : "Sao chép nội dung chuyển khoản"}
                          onPress={() => {
                            const code = licenseTransaction()?.order_code;
                            if (code !== undefined) void copyPaymentMemo(code);
                          }}
                        />
                      </View>
                    </View>

                    <If when={licensePolling()}>
                      <Text testID="license-payment-polling" class="text-xs font-medium text-ink">
                        Đang chờ xác nhận thanh toán tự động…
                      </Text>
                    </If>

                    {/* Polling stopped (timed out / app resumed): let the person re-check by hand instead of a dead spinner. */}
                    <If when={!licensePolling()}>
                      <Button
                        testID="license-check-payment"
                        size="sm"
                        variant="ghost"
                        label="Kiểm tra thanh toán"
                        disabled={licenseLoading()}
                        onPress={() => { void refreshLicenseVerification(); }}
                      />
                    </If>

                    <Button
                      testID="license-cancel-payment"
                      size="sm"
                      variant="destructive"
                      label="Huỷ đơn & chọn gói khác"
                      disabled={licenseLoading()}
                      onPress={resetLicensePayment}
                    />
                  </View>
                </If>
              </View>
            </If>

            {/* TAB: AUTH */}
            <If when={licenseTab() === "auth"}>
              <View class="gap-3">
                <If when={licenseUser() !== null}>
                  <View class="flex-row items-center justify-between gap-3 rounded-[8px] bg-inset p-3">
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="text-xs text-ink-secondary">Đang đăng nhập với:</Text>
                      <Text testID="license-user-email" class="truncate text-[13px] font-semibold text-ink">
                        {licenseUser()?.email ?? ""}
                      </Text>
                    </View>
                    <Button
                      testID="license-logout"
                      size="sm"
                      variant="destructive"
                      label="Đăng xuất"
                      disabled={licenseLoading()}
                      onPress={() => { void logoutLicense(); }}
                    />
                  </View>
                </If>

                <If when={licenseUser() === null}>
                  <View class="gap-3">
                    <Text class="text-[13px] font-semibold text-ink">
                      {isRegisterMode() ? "Đăng ký tài khoản mới" : "Đăng nhập tài khoản"}
                    </Text>

                    <Button
                      testID="license-auth-google"
                      variant="secondary"
                      icon="mail"
                      label="Đăng nhập bằng Google (Gmail)"
                      disabled={!licenseConfigured() || licenseLoading() || licenseGoogleAuthPending()}
                      onPress={() => { void signInLicenseWithGoogle(); }}
                    />

                    <If when={licenseGoogleAuthPending()}>
                      <View
                        testID="license-google-pending"
                        class="gap-2.5 rounded-[8px] border border-edge bg-inset p-3"
                      >
                        <View class="flex-row items-start gap-2">
                          <Icon name="clock" class="tint-ink-secondary" />
                          <View class="min-w-0 flex-1 gap-0.5">
                            <Text class="text-xs font-semibold text-ink">
                              Đang chờ xác nhận từ trình duyệt…
                            </Text>
                            <Text class="text-xs text-ink-secondary">
                              Hoàn tất đăng nhập Google trong cửa sổ trình duyệt vừa mở, hoặc sao chép liên kết nếu trình duyệt không tự bật.
                            </Text>
                          </View>
                        </View>
                        <View class="flex-row items-center justify-end gap-2">
                          <If when={licenseGoogleAuthUrl() !== null}>
                            <Button
                              testID="license-google-copy-url"
                              size="sm"
                              variant="secondary"
                              icon={licenseCopiedGoogleUrl() ? "check" : "copy"}
                              label={licenseCopiedGoogleUrl() ? "Đã sao chép liên kết" : "Sao chép liên kết"}
                              onPress={() => { void copyGoogleAuthUrl(); }}
                            />
                          </If>
                          <Button
                            testID="license-google-cancel"
                            size="sm"
                            variant="ghost"
                            label="Huỷ"
                            onPress={() => { void cancelGoogleLicenseSignIn(); }}
                          />
                        </View>
                      </View>
                    </If>

                    <View class="flex-row items-center gap-3 py-0.5">
                      <View class="flex-1 border-t-[0.5px] border-edge" />
                      <Text class="text-xs text-ink-tertiary">hoặc</Text>
                      <View class="flex-1 border-t-[0.5px] border-edge" />
                    </View>

                    <View class="gap-1">
                      <Text class="text-xs text-ink-secondary">Email</Text>
                      <Input
                        testID="license-auth-email"
                        value={authEmail()}
                        placeholder="name@example.com"
                        onValue={(v) => authEmail.set(v)}
                        onSubmit={() => { void submitAuth(); }}
                      />
                    </View>
                    <View class="gap-1">
                      <Text class="text-xs text-ink-secondary">Mật khẩu</Text>
                      <Input
                        testID="license-auth-password"
                        value={authPassword()}
                        placeholder="••••••••"
                        masked
                        onValue={(v) => authPassword.set(v)}
                        onSubmit={() => { void submitAuth(); }}
                      />
                    </View>
                    <Button
                      testID="license-auth-submit"
                      variant="primary"
                      label={isRegisterMode() ? "Đăng ký" : "Đăng nhập"}
                      disabled={licenseLoading() || !licenseConfigured()}
                      onPress={() => { void submitAuth(); }}
                    />
                    <View class="items-center">
                      <Button
                        testID="license-auth-toggle"
                        size="sm"
                        variant="ghost"
                        label={
                          isRegisterMode()
                            ? "Đã có tài khoản? Đăng nhập"
                            : "Chưa có tài khoản? Đăng ký ngay"
                        }
                        onPress={() => isRegisterMode.set(!isRegisterMode())}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </If>
          </View>
        </Scroll>
      </View>
    </Modal>
  );
}
