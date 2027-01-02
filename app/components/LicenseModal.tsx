import { Text, View } from "nsh";
import { Badge, Button, Icon, Modal } from "../ui";
import {
  cancelGoogleLicenseSignIn,
  closeLicenseModal,
  copyGoogleAuthUrl,
  licenseConfigured,
  licenseCopiedGoogleUrl,
  licenseError,
  licenseGoogleAuthPending,
  licenseGoogleAuthUrl,
  licenseInitials,
  licenseLoading,
  licenseModalOpen,
  licensePreventClose,
  licenseSuccess,
  licenseUser,
  licenseVerification,
  logoutLicense,
  refreshLicenseVerification,
  signInLicenseWithGoogle,
} from "../stores/license";

function isConnectionError(): boolean {
  return licenseVerification()?.reason === "error";
}

function isOfflineGrace(): boolean {
  return licenseVerification()?.reason === "offline_grace";
}

/** Single-screen Account modal for Google OAuth sign-in, session status, and startup gate (RS #738). */
export function LicenseModal() {
  return (
    <Modal
      testID="license-modal"
      open={licenseModalOpen()}
      title="Tài khoản"
      preventClose={licensePreventClose()}
      onClose={closeLicenseModal}
      class="m-auto max-h-full w-[440px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-3">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 text-xs text-ink-secondary">
            Đăng nhập bằng tài khoản Google để sử dụng RSale
          </Text>
          <If when={licensePreventClose()}>
            <View testID="license-gate-badge" class="shrink-0">
              <Badge
                label={isConnectionError() ? "Lỗi kết nối" : "Cần đăng nhập"}
                tone="warning"
              />
            </View>
          </If>
        </View>

        <If when={licensePreventClose()}>
          <View
            testID="license-gate-banner"
            class="gap-2 rounded-[8px] border border-warning/30 bg-warning/10 p-3"
          >
            <View class="flex-row items-center justify-between gap-3">
              <View class="min-w-0 flex-1 gap-1">
                <Text class="text-xs font-semibold text-warning">
                  {isConnectionError()
                    ? "Không thể kết nối máy chủ tài khoản"
                    : "Yêu cầu đăng nhập tài khoản Google"}
                </Text>
                <Text class="text-xs text-ink-secondary">
                  {isConnectionError()
                    ? "Vui lòng kiểm tra kết nối mạng và thử lại."
                    : "Vui lòng đăng nhập bằng tài khoản Google để tiếp tục sử dụng RSale."}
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

        <If when={!licenseConfigured()}>
          <View
            testID="license-unconfigured-banner"
            class="flex-row items-start gap-2.5 rounded-[8px] border border-edge bg-inset p-3.5"
          >
            <Icon name="shield-check" class="tint-ink-secondary" />
            <View class="min-w-0 flex-1 gap-1">
              <Text class="text-[13px] font-semibold text-ink">
                Chế độ cục bộ miễn phí (AGPL-3.0)
              </Text>
              <Text class="text-xs text-ink-secondary">
                Bản tự dựng này không cấu hình máy chủ đăng nhập. Cổng đăng nhập đã tắt — bạn có thể đóng hộp thoại và sử dụng RSale tự do.
              </Text>
            </View>
          </View>
        </If>

        <If when={licenseConfigured() && licenseUser() === null}>
          <View class="gap-3">
            <Button
              testID="license-auth-google"
              variant="primary"
              icon="mail"
              label="Đăng nhập bằng Google"
              disabled={licenseLoading() || licenseGoogleAuthPending()}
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
          </View>
        </If>

        <If when={licenseUser() !== null}>
          <View class="gap-3">
            <View class="gap-2.5 rounded-[8px] border border-edge bg-inset p-3.5">
              <View class="flex-row items-center gap-3">
                <View class="h-9 w-9 shrink-0 items-center justify-center rounded-full bg-accent/15">
                  <Text class="text-xs font-semibold text-accent-text">
                    {licenseInitials(licenseUser()?.email)}
                  </Text>
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <Text class="text-xs text-ink-secondary">Tài khoản Google</Text>
                  <Text testID="license-user-email" class="truncate text-[13px] font-semibold text-ink">
                    {licenseUser()?.email ?? ""}
                  </Text>
                </View>
                <View testID="license-status-valid" class="shrink-0">
                  <Badge label="Đã đăng nhập" tone="success" />
                </View>
              </View>

              <If when={isOfflineGrace()}>
                <Text testID="license-offline-grace" class="text-xs text-ink-secondary">
                  Đang sử dụng chế độ ngoại tuyến tạm thời — sẽ tự kiểm tra lại khi có kết nối mạng.
                </Text>
              </If>
            </View>

            <View class="flex-row items-center justify-end gap-2">
              <Button
                testID="license-recheck"
                size="sm"
                variant="secondary"
                icon="refresh-cw"
                label={licenseLoading() ? "Đang kiểm tra…" : "Kiểm tra lại"}
                disabled={licenseLoading()}
                onPress={() => { void refreshLicenseVerification(); }}
              />
              <Button
                testID="license-logout"
                size="sm"
                variant="destructive"
                label="Đăng xuất"
                disabled={licenseLoading()}
                onPress={() => { void logoutLicense(); }}
              />
            </View>
          </View>
        </If>
      </View>
    </Modal>
  );
}
