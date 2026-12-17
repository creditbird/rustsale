import { Image, Scroll, Text, View } from "nsh";
import { Progress } from "nsh/base";
import brandLogo from "../assets/tray-icon.png";
import { Badge, Button, Modal } from "../ui";
import {
  closeUpdateModal,
  downloadAndInstallUpdate,
  formatBytes,
  relaunchToInstallUpdate,
  updaterState,
} from "../stores/updater";

/** Modal showing available software update details, download progress, install and relaunch (UI-45). */
export function UpdateModal() {
  return (
    <Modal
      testID="update-modal"
      open={updaterState().modalOpen}
      title="Cập nhật phần mềm mới"
      preventClose={updaterState().status === "downloading"}
      onClose={closeUpdateModal}
      class="m-auto max-h-full w-[520px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
    >
      <View class="gap-4">
        <View class="flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Image
              testID="update-brand-logo"
              src={brandLogo}
              accessibilityLabel="RSale"
              style={{ width: 24, height: 24, borderRadius: 6 }}
            />
            <Text class="text-xs text-ink-secondary">
              RSale CRM & Outreach Pro
            </Text>
          </View>
          <If when={updaterState().availableVersion !== null}>
            <Badge
              label={`v${updaterState().availableVersion ?? ""}`}
              tone="success"
            />
          </If>
        </View>

        <View class="flex-row gap-3 rounded-[8px] bg-inset p-3">
          <View class="flex-1 gap-1">
            <Text class="text-xs text-ink-secondary">Phiên bản hiện tại</Text>
            <Text testID="update-current-version" class="text-[13px] font-semibold text-ink">
              {`v${updaterState().currentVersion}`}
            </Text>
          </View>
          <View class="flex-1 gap-1 border-l-[0.5px] border-edge pl-3">
            <Text class="text-xs text-ink-secondary">Phiên bản mới nhất</Text>
            <Text testID="update-available-version" class="text-[13px] font-semibold text-success">
              {`v${updaterState().availableVersion ?? "---"}`}
            </Text>
          </View>
        </View>

        <View class="gap-1.5">
          <Text class="text-xs font-medium text-ink-secondary">
            Ghi chú phát hành
          </Text>
          <View class="rounded-[8px] bg-inset">
            <Scroll class="h-32 p-3">
              <If when={(updaterState().releaseNotes ?? "").trim() !== ""}>
                <Text testID="update-release-notes" class="text-xs text-ink">
                  {updaterState().releaseNotes ?? ""}
                </Text>
              </If>
              <If when={(updaterState().releaseNotes ?? "").trim() === ""}>
                <Text testID="update-release-notes" class="text-xs text-ink-secondary">
                  Không có ghi chú phát hành chi tiết.
                </Text>
              </If>
            </Scroll>
          </View>
        </View>

        <If when={updaterState().status === "downloading"}>
          <View testID="update-progress-box" class="gap-2 rounded-[8px] bg-inset p-3">
            <View class="flex-row items-center justify-between">
              <Text class="text-xs font-medium text-ink">
                Đang tải bản cập nhật…
              </Text>
              <Text testID="update-progress-pct" class="text-xs font-medium text-ink tabular-nums">
                {`${updaterState().progress.percentage}%`}
              </Text>
            </View>
            <Progress
              value={updaterState().progress.percentage}
              indeterminate={updaterState().progress.total <= 0}
              accessibilityLabel="Tiến độ tải bản cập nhật"
              trackClass="h-2 rounded-full bg-ink/8"
              indicatorClass="h-2 rounded-full bg-ink"
            />
            <View class="flex-row items-center justify-between">
              <Text testID="update-progress-bytes" class="text-xs text-ink-secondary tabular-nums">
                {`Đã tải: ${formatBytes(updaterState().progress.received)}`}
              </Text>
              <If when={updaterState().progress.total > 0}>
                <Text class="text-xs text-ink-secondary">
                  {`Tổng: ${formatBytes(updaterState().progress.total)}`}
                </Text>
              </If>
            </View>
          </View>
        </If>

        <If when={updaterState().status === "downloaded"}>
          <View testID="update-downloaded-banner" class="gap-1 rounded-[8px] border border-success/30 bg-success/10 p-3">
            <Text class="text-xs font-semibold text-success">
              Tải bản cập nhật thành công!
            </Text>
            <Text class="text-xs text-ink-secondary">
              Khởi động lại ứng dụng để hoàn tất cài đặt phiên bản mới.
            </Text>
          </View>
        </If>

        <If when={updaterState().status === "error"}>
          <View testID="update-error-banner" class="gap-1 rounded-[8px] border border-danger/30 bg-danger/10 p-3">
            <Text class="text-xs font-semibold text-danger">
              Cập nhật thất bại
            </Text>
            <Text class="text-xs text-danger">
              {updaterState().errorMessage ?? "Vui lòng kiểm tra kết nối mạng và thử lại."}
            </Text>
          </View>
        </If>

        <If when={updaterState().status === "available" && !updaterState().canInstall}>
          <View testID="update-manual-banner" class="gap-1 rounded-[8px] border border-warning/30 bg-warning/10 p-3">
            <Text class="text-xs font-semibold text-warning">
              Cần cập nhật thủ công
            </Text>
            <Text class="text-xs text-ink-secondary">
              {updaterState().releaseUrl
                ? `Tải bản mới tại: ${updaterState().releaseUrl}`
                : "Bản cài đặt hiện tại không hỗ trợ tự ghi đè."}
            </Text>
          </View>
        </If>

        <View class="flex-row items-center justify-end gap-2 border-t-[0.5px] border-edge pt-3">
          <If when={updaterState().status === "downloaded"}>
            <Button
              testID="update-later"
              size="sm"
              label="Để sau"
              onPress={closeUpdateModal}
            />
            <Button
              testID="update-restart"
              size="sm"
              variant="primary"
              label="Khởi động lại ngay"
              onPress={() => { void relaunchToInstallUpdate(); }}
            />
          </If>

          <If when={updaterState().status === "downloading"}>
            <Button
              testID="update-downloading"
              size="sm"
              label="Đang cập nhật…"
              disabled
              onPress={() => {}}
            />
          </If>

          <If when={updaterState().status !== "downloaded" && updaterState().status !== "downloading"}>
            <Button
              testID="update-later"
              size="sm"
              variant="ghost"
              label="Để sau"
              onPress={closeUpdateModal}
            />
            <Button
              testID="update-now"
              size="sm"
              variant="primary"
              label="Cập nhật ngay"
              disabled={updaterState().availableVersion === null || !updaterState().canInstall}
              onPress={() => { void downloadAndInstallUpdate(); }}
            />
          </If>
        </View>
      </View>
    </Modal>
  );
}
