import { computed, Image, Scroll, cleanup, signal, Text, View } from "nsh";
import { checkForAppUpdate, openUpdateModal, updaterState } from "../stores/updater";
import { ConversationNetwork, Conversations, Facebook, Settings, Templates, Zalo, type BackupCreateResult, type BackupDataSummary, type BackupInspectResult, type BackupRestoreResult } from "../stores/coreBridge";
import { emitCoreEvent, subscribeCoreEvents } from "../stores/coreEventSource";
import { isZaloAuthExpiredError, isZaloQrExpiredError, localizeChannelError, shouldShowRuntimeBadge, zaloQrErrorMessage } from "../stores/channelAccountStatus";
import { Badge, Button, CARD, Checkbox, Chip, EmptyState, ErrorState, IconButton, Input, LoadingState, Modal, Page as PageFrame, Tabs } from "../ui";
import type { BadgeTone } from "../ui/Badge";
import { coreDataDir, failure, importDataDir, startCore } from "../stores/core";
import { recoverZaloWorkerOnScreenOpen, zaloWorkerNotice, zaloWorkerPermanent, zaloWorkerState } from "../stores/zaloWorker";
import { qrPngDataUrl } from "../stores/mediaSpool";
import { facebookTokenFromInput } from "../stores/facebookToken";
import { type DiscoveredPage, discoverPagesChecked, sayFor, saveDiscoveredPage, saveManualAccount } from "../stores/netEngine";
import { notify, report } from "../stores/toast";
import { engineCanStart, engineCanStop, engineProblem, engineRestarts, engineState, engineStateLabel, startEngine, stopEngine } from "../stores/engine";
import { autostartState, openContainingFolder, realDeps, setAutostart, testNotification as showTestNotification } from "../stores/gapShims";
import { BACKUP_CHANNELS, BACKUP_SAY, asCount, formatBackupDate, formatBytes, normalizeChannels, normalizeSummary, pickAndStageBackup, realBackupStageDeps } from "../stores/backupRestore";
import { chatPattern, setChatPattern, setShowRecalledOriginal, showRecalledOriginal } from "../stores/uiPrefs";
import { applyCurrency } from "../stores/currency";
import { appLanguage, applyLanguage, t } from "../stores/i18n";
import { TelegramAccounts } from "../components/settings/TelegramAccounts";
import { StorageManagementCard } from "../components/settings/StorageManagementCard";

interface NotificationSettings {
  enabled: boolean;
  sound_enabled: boolean;
  privacy_mode: boolean;
  mute_groups: boolean;
}

interface TraySettings {
  close_to_tray: boolean;
  dnd_enabled: boolean;
}

interface CurrencySettings {
  base_currency: string;
  exchange_rate: number;
}

interface ZaloAccount {
  accountKey: string;
  displayName: string | null;
  avatar: string | null;
  authStatus: string;
  authCheckedAt: string | null;
  authError: string | null;
  runtimeStatus: string;
  lastConnectedAt: string | null;
  lastError: string | null;
}

interface SmtpAccount {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  from_email: string;
  from_name: string;
  security: string;
}

interface FacebookAccount {
  channelAccountId: number;
  pageId: string;
  pageName: string | null;
  avatarUrl: string | null;
  tokenStatus: string;
  grantedScopes: string[];
  runtimeStatus: string;
  lastConnectedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

/** Payload of `whatsapp-qr-code`: camelCase on the wire (`WhatsAppQrCodePayload`); snake_case kept only as a fallback. */
interface WhatsAppQrPayload {
  attemptId?: string;
  qrRaw?: string;
  expiresInSec?: number;
  sequence?: number;
  attempt_id?: string;
  qr_raw?: string;
  expires_in_sec?: number;
}

interface WhatsAppAccount {
  id: number;
  provider_account_key: string;
  display_name: string | null;
  phone_number: string | null;
}

interface DirectChatAccount {
  id: number;
  channel: string;
  displayName?: string | null;
  connectionStatus?: string | null;
}

const SECURITY = ["STARTTLS", "TLS", "NONE"] as const;

const LANGUAGES = [
  { id: "vi", label: "Tiếng Việt" },
  { id: "en", label: "English" },
] as const;

export { localizeChannelError, shouldShowRuntimeBadge };

function authTone(status: string): BadgeTone {
  if (status === "valid" || status === "connected") return "success";
  if (status === "expired" || status === "error" || status === "invalid" || status === "revoked") return "danger";
  if (status === "checking" || status === "degraded" || status === "connecting") return "warning";
  return "neutral";
}

function authLabel(status: string): string {
  if (status === "valid") return "Hợp lệ";
  if (status === "checking") return "Đang kiểm tra";
  if (status === "expired") return "Hết hạn";
  if (status === "error") return "Lỗi xác thực";
  return "Chưa rõ";
}

function runtimeLabel(status: string): string {
  if (status === "connected") return "Đang chạy";
  if (status === "connecting") return "Đang kết nối";
  if (status === "degraded") return "Chập chờn";
  if (status === "invalid") return "Không hợp lệ";
  return "Đã ngắt";
}

function tokenLabel(status: string): string {
  if (status === "valid") return "Token hợp lệ";
  if (status === "expired") return "Token hết hạn";
  if (status === "invalid") return "Token không hợp lệ";
  if (status === "revoked") return "Token bị thu hồi";
  return "Chưa rõ token";
}

/** Checks the currency form before the core is asked. */
export function validateCurrency(base: string, rate: string): string | null {
  if (base !== "VND" && base !== "USD") return "Chỉ chọn VND hoặc USD.";
  const value = Number(rate.replace(/,/g, "").trim());
  if (!Number.isFinite(value) || value <= 0) return "Tỷ giá phải là số lớn hơn 0.";
  return null;
}

/** Checks the SMTP form before the core is asked. */
export function validateSmtp(v: { name: string; host: string; port: string; fromEmail: string }): string | null {
  if (v.name.trim() === "") return "Cần nhập tên tài khoản.";
  if (v.host.trim() === "") return "Cần nhập SMTP host.";
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "Cổng SMTP phải trong khoảng 1–65535.";
  if (v.fromEmail.trim() === "") return "Cần nhập email người gửi.";
  return null;
}

/** Checks the Facebook form before the core is asked. */
export function validateFacebook(pageId: string, token: string): string | null {
  if (pageId.trim() === "") return "Cần nhập Page ID.";
  if (token.trim() === "") return "Cần nhập access token.";
  return null;
}

const BACKUP_COLUMNS = (
  <View class="flex-row items-center gap-2">
    <Text class="min-w-0 flex-1 text-[12px] font-medium text-ink-secondary">Dữ liệu</Text>
    <Text class="w-[88px] text-right text-[12px] font-medium text-ink-secondary">Hội thoại</Text>
    <Text class="w-[88px] text-right text-[12px] font-medium text-ink-secondary">Tin nhắn</Text>
  </View>
);

/** The summary table of a backup: leads, categories, templates, then the four channels and the total. */
function BackupSummaryTable(props: { prefix: string; summary: () => BackupDataSummary | null }) {
  const count = (key: (typeof BACKUP_CHANNELS)[number]["key"], field: "conversations" | "messages") =>
    String(props.summary()?.channels[key][field] ?? 0);
  return (
    <View testID={`${props.prefix}-summary`} class="gap-1 rounded-lg border border-edge bg-inset p-3">
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] text-ink">Khách hàng</Text>
        <Text testID={`${props.prefix}-leads`} class="text-right text-[13px] text-ink">{String(props.summary()?.leads ?? 0)}</Text>
      </View>
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] text-ink">Danh mục</Text>
        <Text testID={`${props.prefix}-categories`} class="text-right text-[13px] text-ink">{String(props.summary()?.categories ?? 0)}</Text>
      </View>
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] text-ink">Mẫu tin nhắn</Text>
        <Text testID={`${props.prefix}-templates`} class="text-right text-[13px] text-ink">{String(props.summary()?.templates ?? 0)}</Text>
      </View>
      <View class="my-1 border-t-[0.5px] border-edge" />
      {BACKUP_COLUMNS}
      <Each of={BACKUP_CHANNELS} key={(c) => c.key}>
        {(c) => (
          <View testID={`${props.prefix}-row-${c().key}`} class="flex-row items-center gap-2">
            <Text class="min-w-0 flex-1 text-[13px] text-ink">{c().label}</Text>
            <Text testID={`${props.prefix}-conv-${c().key}`} class="w-[88px] text-right text-[13px] text-ink">{count(c().key, "conversations")}</Text>
            <Text testID={`${props.prefix}-msg-${c().key}`} class="w-[88px] text-right text-[13px] text-ink">{count(c().key, "messages")}</Text>
          </View>
        )}
      </Each>
      <View class="my-1 border-t-[0.5px] border-edge" />
      <View class="flex-row items-center gap-2">
        <Text class="min-w-0 flex-1 text-[13px] font-semibold text-ink">Tổng</Text>
        <Text testID={`${props.prefix}-total-conv`} class="w-[88px] text-right text-[13px] font-semibold text-ink">{String(props.summary()?.totalConversations ?? 0)}</Text>
        <Text testID={`${props.prefix}-total-msg`} class="w-[88px] text-right text-[13px] font-semibold text-ink">{String(props.summary()?.totalMessages ?? 0)}</Text>
      </View>
    </View>
  );
}

/** RS #422: "Sao lưu & Khôi phục dữ liệu": one `.rsbak` file, created here and merged back safely. */
function BackupRestoreCard() {
  let disposed = false;
  // A staged copy still owned by this card (picked file); every exit path discards it.
  let staged: { stageId?: string; stagePath?: string } | null = null;
  const discardStaged = async () => {
    const s = staged;
    staged = null;
    if (s === null) return;
    try { await Settings.stageBackupDiscard(s); } catch { /* the worker reaps stale stages on its own */ }
  };
  cleanup(() => {
    disposed = true;
    void discardStaged();
  });

  // ---- Create ----
  const createOpen = signal(false);
  const creating = signal(false);
  const createPath = signal("");
  const created = signal<BackupCreateResult | null>(null);
  const createError = signal<string | null>(null);

  const closeCreate = () => {
    if (creating()) return;
    createOpen.set(false);
    created.set(null);
    createError.set(null);
  };

  const runCreate = async () => {
    if (creating()) return;
    creating.set(true);
    createError.set(null);
    try {
      await startCore();
      const out = createPath().trim();
      const r = (await Settings.createBackup(out === "" ? undefined : out)) as BackupCreateResult;
      if (disposed) return;
      created.set({ ...r, summary: normalizeSummary(r?.summary) });
      notify("Đã tạo file sao lưu", "success");
    } catch (e) {
      if (disposed) return;
      createError.set(failure(e, BACKUP_SAY).message);
    } finally {
      if (!disposed) creating.set(false);
    }
  };

  const openFolder = async () => {
    const p = created()?.outputPath;
    if (p === undefined) return;
    try {
      await openContainingFolder(p, realDeps(), await coreDataDir());
    } catch {
      if (!disposed) createError.set("Không mở được thư mục. Hãy mở thủ công theo đường dẫn ở trên.");
    }
  };

  // ---- Restore ----
  const restoreOpen = signal(false);
  const busy = signal(false); // staging / inspecting
  const restoring = signal(false);
  const progress = signal("");
  const pathInput = signal("");
  const inspected = signal<BackupInspectResult | null>(null);
  const restored = signal<BackupRestoreResult | null>(null);
  const restoreError = signal<string | null>(null);
  const tooLarge = signal(false);
  const working = computed(() => busy() || restoring());

  const resetRestore = () => {
    inspected.set(null);
    restored.set(null);
    restoreError.set(null);
    tooLarge.set(false);
    progress.set("");
    pathInput.set("");
  };

  const closeRestore = () => {
    if (working()) return;
    void discardStaged();
    restoreOpen.set(false);
    resetRestore();
  };

  const showInspect = (r: BackupInspectResult) => {
    inspected.set({ ...r, summary: normalizeSummary(r?.summary) });
  };

  const pickAndInspect = async () => {
    if (working()) return;
    busy.set(true);
    restoreError.set(null);
    tooLarge.set(false);
    try {
      await startCore();
      await discardStaged();
      const out = await pickAndStageBackup(realBackupStageDeps(), {
        onProgress: (w, total) => {
          if (disposed) return true;
          progress.set(`Đang sao chép ${formatBytes(w)} / ${formatBytes(total)}…`);
        },
      });
      if (disposed) return;
      progress.set("");
      if (out.kind === "cancelled") return;
      if (out.kind === "tooLarge") { tooLarge.set(true); return; }
      if (out.kind === "badName") {
        restoreError.set("Chỉ nhận tệp .rsbak, .zip, .db hoặc .sqlite.");
        return;
      }
      staged = { stageId: out.stageId, stagePath: out.stagePath };
      const r = (await Settings.inspectBackup(out.stagePath)) as BackupInspectResult;
      if (disposed) return;
      showInspect(r);
    } catch (e) {
      if (disposed) return;
      restoreError.set(failure(e, BACKUP_SAY).message);
      await discardStaged();
    } finally {
      if (!disposed) { busy.set(false); progress.set(""); }
    }
  };

  const inspectPath = async () => {
    if (working()) return;
    const p = pathInput().trim();
    if (p === "") { restoreError.set("Cần nhập đường dẫn tệp sao lưu."); return; }
    busy.set(true);
    restoreError.set(null);
    try {
      await startCore();
      await discardStaged();
      const r = (await Settings.inspectBackup(p)) as BackupInspectResult;
      if (disposed) return;
      showInspect(r);
    } catch (e) {
      if (disposed) return;
      restoreError.set(failure(e, BACKUP_SAY).message);
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const confirmRestore = async () => {
    const info = inspected();
    if (restoring() || info === null) return;
    restoring.set(true);
    restoreError.set(null);
    try {
      const r = (await Settings.restoreBackup(info.inputPath)) as BackupRestoreResult;
      if (disposed) return;
      restored.set({ ...r, channels: normalizeChannels(r?.channels) });
      notify(`Đã khôi phục ${asCount(r?.importedMessages)} tin nhắn mới`, "success");
      emitCoreEvent("conversation-invalidated", {});
      await discardStaged();
    } catch (e) {
      if (disposed) return;
      restoreError.set(failure(e, BACKUP_SAY).message);
    } finally {
      if (!disposed) restoring.set(false);
    }
  };

  const cancelPreview = () => {
    if (working()) return;
    void discardStaged();
    inspected.set(null);
    restoreError.set(null);
  };

  const summaryOf = computed(() => inspected()?.summary ?? null);
  const formatLabel = computed(() => (inspected()?.format === "rsbak" ? "Tệp .rsbak (đã kiểm tra toàn vẹn)" : "Cơ sở dữ liệu SQLite (.db)"));

  return (
    <View testID="settings-backup-card" class={`gap-3 p-4 ${CARD}`}>
      <Text class="text-[15px] font-semibold text-ink">Sao lưu & Khôi phục dữ liệu</Text>
      <Text class="text-[13px] text-ink-secondary">
        Tạo 1 tệp sao lưu duy nhất (.rsbak) để lưu an toàn lên Google Drive, OneDrive hoặc ổ cứng. Tệp sao lưu không chứa cookie hay mật khẩu đăng nhập.
      </Text>
      <View class="flex-row justify-end gap-2">
        <Button testID="settings-backup-restore-open" label="Khôi phục từ file" onPress={() => restoreOpen.set(true)} />
        <Button testID="settings-backup-create-open" variant="primary" label="Tạo file sao lưu" onPress={() => createOpen.set(true)} />
      </View>

      <Modal testID="settings-backup-create-modal" open={createOpen()} title="Tạo file sao lưu" onClose={closeCreate} preventClose={creating()}>
        <View class="min-h-0 gap-3">
          <If when={created() === null}>
            <Text class="text-[13px] text-ink-secondary">
              Để trống ô bên dưới để lưu vào thư mục exports của ứng dụng (rsale-backup-NGÀY-GIỜ.rsbak), hoặc nhập đường dẫn tệp .rsbak muốn lưu.
            </Text>
            <Input testID="settings-backup-create-path" value={createPath()} placeholder="Đường dẫn lưu (không bắt buộc)"
              onValue={(v) => createPath.set(v)} />
            <If when={createError() !== null}>
              <Text testID="settings-backup-create-error" class="text-[13px] text-danger">{createError() ?? ""}</Text>
            </If>
            <View class="flex-row justify-end gap-2">
              <Button testID="settings-backup-create-cancel" label="Huỷ" disabled={creating()} onPress={closeCreate} />
              <Button testID="settings-backup-create-run" variant="primary"
                label={creating() ? "Đang tạo…" : createError() !== null ? "Thử lại" : "Tạo file sao lưu"}
                disabled={creating()} onPress={() => { void runCreate(); }} />
            </View>
          </If>
          <If when={created() !== null}>
            <View testID="settings-backup-created" class="gap-1 rounded-lg border border-edge bg-inset p-3">
              <Text class="text-[13px] font-semibold text-success">Đã tạo file sao lưu.</Text>
              <Text testID="settings-backup-created-name" class="text-[13px] text-ink">{`Tên tệp: ${created()?.fileName ?? ""}`}</Text>
              <Text testID="settings-backup-created-size" class="text-[13px] text-ink">{`Dung lượng: ${formatBytes(created()?.sizeBytes ?? 0)}`}</Text>
              <Text testID="settings-backup-created-path" class="text-[12px] text-ink-secondary">{`Vị trí: ${created()?.outputPath ?? ""}`}</Text>
            </View>
            <BackupSummaryTable prefix="settings-backup-created" summary={() => created()?.summary ?? null} />
            <If when={createError() !== null}>
              <Text testID="settings-backup-open-error" class="text-[13px] text-danger">{createError() ?? ""}</Text>
            </If>
            <View class="flex-row justify-end gap-2">
              <Button testID="settings-backup-open-folder" label="Mở thư mục chứa file" onPress={() => { void openFolder(); }} />
              <Button testID="settings-backup-created-done" variant="primary" label="Đóng" onPress={closeCreate} />
            </View>
          </If>
        </View>
      </Modal>

      <Modal testID="settings-backup-restore-modal" open={restoreOpen()} title="Khôi phục từ file" onClose={closeRestore} preventClose={working()}>
        <View class="min-h-0 gap-3">
          <If when={inspected() === null && restored() === null}>
            <Text class="text-[13px] text-ink-secondary">Bước 1/2: chọn tệp sao lưu (.rsbak, .zip hoặc .db). Dữ liệu chỉ được xem trước, chưa thay đổi gì.</Text>
            <Button testID="settings-backup-pick" variant="primary" label={busy() ? "Đang xử lý…" : "Chọn tệp sao lưu (.rsbak, .zip, .db)"}
              disabled={working()} onPress={() => { void pickAndInspect(); }} />
            <If when={progress() !== ""}>
              <Text testID="settings-backup-progress" class="text-[12px] text-ink-secondary">{progress()}</Text>
            </If>
            <If when={tooLarge()}>
              <Text testID="settings-backup-too-large" class="text-[13px] text-warning">
                Tệp lớn hơn 512 MB nên không thể chọn trực tiếp. Hãy nhập đường dẫn tệp vào ô bên dưới rồi bấm "Kiểm tra tệp".
              </Text>
            </If>
            <View class="gap-2">
              <Text class="text-[12px] text-ink-secondary">Hoặc nhập đường dẫn tệp trên máy này (không cần sao chép, dùng cho tệp lớn):</Text>
              <Input testID="settings-backup-path" value={pathInput()} placeholder="/đường/dẫn/rsale-backup.rsbak"
                onValue={(v) => pathInput.set(v)} onSubmit={() => { void inspectPath(); }} />
              <View class="flex-row justify-end">
                <Button testID="settings-backup-inspect" label="Kiểm tra tệp" disabled={working()} onPress={() => { void inspectPath(); }} />
              </View>
            </View>
            <If when={restoreError() !== null}>
              <Text testID="settings-backup-restore-error" class="text-[13px] text-danger">{restoreError() ?? ""}</Text>
            </If>
            <View class="flex-row justify-end">
              <Button testID="settings-backup-restore-close" label="Huỷ" disabled={working()} onPress={closeRestore} />
            </View>
          </If>
          <If when={inspected() !== null && restored() === null}>
            <Text class="text-[13px] text-ink-secondary">Bước 2/2: xem trước và xác nhận khôi phục.</Text>
            <View class="gap-1">
              <Text testID="settings-backup-format" class="text-[13px] font-semibold text-ink">{formatLabel()}</Text>
              <If when={formatBackupDate(inspected()?.createdAt ?? null) !== ""}>
                <Text testID="settings-backup-date" class="text-[12px] text-ink-secondary">{`Tạo lúc: ${formatBackupDate(inspected()?.createdAt ?? null)}`}</Text>
              </If>
            </View>
            <BackupSummaryTable prefix="settings-backup-preview" summary={summaryOf} />
            <Text testID="settings-backup-safety" class="text-[12px] text-ink-secondary">
              Tự động sao lưu dữ liệu hiện tại trước khi khôi phục. Chế độ gộp thông minh giữ nguyên 100% phiên đăng nhập Zalo/WhatsApp/Messenger/Email đang hoạt động và không sửa tệp sao lưu gốc.
            </Text>
            <If when={restoreError() !== null}>
              <Text testID="settings-backup-restore-error" class="text-[13px] text-danger">{restoreError() ?? ""}</Text>
            </If>
            <View class="flex-row justify-end gap-2">
              <Button testID="settings-backup-cancel" label="Huỷ" disabled={working()} onPress={cancelPreview} />
              <Button testID="settings-backup-confirm" variant="primary"
                label={restoring() ? "Đang khôi phục…" : restoreError() !== null ? "Thử lại" : "Xác nhận khôi phục"}
                disabled={working() || inspected()?.valid === false} onPress={() => { void confirmRestore(); }} />
            </View>
          </If>
          <If when={restored() !== null}>
            <View testID="settings-backup-result" class="gap-1 rounded-lg border border-edge bg-inset p-3">
              <Text class="text-[13px] font-semibold text-success">Đã khôi phục xong dữ liệu.</Text>
              <Text testID="settings-backup-result-leads" class="text-[13px] text-ink">{`Khách hàng mới: ${restored()?.importedLeads ?? 0}`}</Text>
              <Text testID="settings-backup-result-conv" class="text-[13px] text-ink">{`Hội thoại: ${restored()?.importedConversations ?? 0}`}</Text>
              <Text testID="settings-backup-result-msg" class="text-[13px] text-ink">{`Tin nhắn mới nhập: ${restored()?.importedMessages ?? 0} (bỏ qua ${restored()?.skippedMessages ?? 0} tin trùng)`}</Text>
              <Text class="text-[12px] text-ink-secondary">Dữ liệu trước khi khôi phục đã được sao lưu tự động.</Text>
            </View>
            <View class="flex-row justify-end">
              <Button testID="settings-backup-restore-done" variant="primary" label="Đóng" onPress={closeRestore} />
            </View>
          </If>
        </View>
      </Modal>
    </View>
  );
}

/** Settings, part A: notifications, tray, currency and app updates. */
function GeneralSettings() {
  const notifications = signal<NotificationSettings>({
    enabled: true,
    sound_enabled: true,
    privacy_mode: false,
    mute_groups: false,
  });
  const tray = signal<TraySettings>({ close_to_tray: true, dnd_enabled: false });
  const base = signal("VND");
  const rate = signal("25400");
  const ready = signal(false);
  const failed = signal(false);
  const busy = signal(false);
  const formError = signal<string | null>(null);
  const testing = signal(false);
  const language = signal("vi");
  const savingLanguage = signal(false);
  const autostart = signal(false);
  const autostartSupported = signal(true);
  const autostartBusy = signal(false);

  const load = async () => {
    try {
      await startCore();
      const [n, t, c, lang] = await Promise.all([
        Settings.notifications(),
        Settings.tray(),
        Settings.currency(),
        Settings.language(),
      ]);
      notifications.set(n as NotificationSettings);
      tray.set(t as TraySettings);
      const currency = c as CurrencySettings;
      applyCurrency(currency);
      base.set(currency.base_currency);
      rate.set(String(currency.exchange_rate));
      const appliedLang = applyLanguage(lang);
      language.set(appliedLang);
      ready.set(true);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const loadAutostart = async () => {
    try {
      const state = await autostartState();
      autostart.set(state.enabled);
      autostartSupported.set(state.supported);
    } catch (e) {
      autostartSupported.set(false);
      report(e, { retry: () => { void loadAutostart(); } });
    }
  };

  const saveSettings = async (next: NotificationSettings) => {
    if (busy()) return;
    const before = notifications();
    notifications.set(next);
    busy.set(true);
    try {
      await Settings.updateNotifications(next);
    } catch (e) {
      notifications.set(before);
      report(e, { retry: () => { void saveSettings(next); } });
    } finally {
      busy.set(false);
    }
  };

  const setTray = async (next: TraySettings, saved: () => Promise<unknown>) => {
    if (busy()) return;
    const before = tray();
    tray.set(next);
    busy.set(true);
    try {
      await saved();
    } catch (e) {
      tray.set(before);
      report(e, { retry: () => { void setTray(next, saved); } });
    } finally {
      busy.set(false);
    }
  };

  const saveCurrency = async () => {
    if (busy()) return;
    const problem = validateCurrency(base(), rate());
    if (problem) { formError.set(problem); return; }
    formError.set(null);
    busy.set(true);
    try {
      const saved = (await Settings.updateCurrency(base(), Number(rate().replace(/,/g, "").trim()))) as CurrencySettings;
      applyCurrency(saved);
      base.set(saved.base_currency);
      rate.set(String(saved.exchange_rate));
      notify("Đã lưu tiền tệ", "success");
    } catch (e) {
      const f = report(e, { retry: () => { void saveCurrency(); } });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      busy.set(false);
    }
  };

  const testNotification = async () => {
    if (testing()) return;
    testing.set(true);
    try {
      await showTestNotification(notifications());
      notify("Đã gửi thông báo thử", "success");
    } catch (e) {
      report(e, { retry: () => { void testNotification(); } });
    } finally {
      testing.set(false);
    }
  };

  const updateBusy = () => {
    const status = updaterState().status;
    return status === "checking" || status === "downloading";
  };

  const updateStatusText = () => {
    const s = updaterState();
    if (s.status === "checking") return "Đang kiểm tra…";
    if (s.status === "available" && s.availableVersion) return `Có bản mới v${s.availableVersion}.`;
    if (s.status === "up-to-date") return "Bạn đang dùng bản mới nhất.";
    if (s.status === "downloading") return `Đang tải bản cập nhật… ${s.progress.percentage}%`;
    if (s.status === "downloaded") return "Đã tải xong bản cập nhật. Khởi động lại để cài đặt.";
    if (s.status === "error") return s.errorMessage ?? "Không kiểm tra được cập nhật.";
    return "Chưa kiểm tra.";
  };

  const checkUpdates = async () => {
    await checkForAppUpdate({ silent: false, openOnAvailable: false });
  };

  const chooseLanguage = async (next: string) => {
    if (savingLanguage() || language() === next) return;
    const before = language();
    language.set(next);
    savingLanguage.set(true);
    try {
      const saved = (await Settings.setLanguage(next)) as { language: string };
      const appliedLang = applyLanguage(saved);
      language.set(appliedLang);
      notify("Đã lưu ngôn ngữ", "success");
    } catch (e) {
      language.set(before);
      applyLanguage(before);
      report(e, { retry: () => { void chooseLanguage(next); } });
    } finally {
      savingLanguage.set(false);
    }
  };

  const saveAutostart = async (next: boolean) => {
    if (autostartBusy()) return;
    const before = autostart();
    autostart.set(next);
    autostartBusy.set(true);
    try {
      const saved = await setAutostart(next);
      autostart.set(saved.enabled);
      notify(saved.enabled ? "Sẽ mở RSale khi đăng nhập máy" : "Đã tắt mở RSale khi đăng nhập máy", "success");
    } catch (e) {
      autostart.set(before);
      report(e, { retry: () => { void saveAutostart(next); } });
    } finally {
      autostartBusy.set(false);
    }
  };

  void load();
  void loadAutostart();

  // #335: the tray menu's "Không làm phiền" saves through the worker and emits `tray-dnd-changed`; the switch here
  // follows it, so the two always show the stored value (before this, the switch kept the value read at open).
  const stopDndSync = subscribeCoreEvents((name, payload) => {
    if (name === "tray-dnd-changed" && typeof payload === "boolean" && payload !== tray().dnd_enabled) {
      tray.set({ ...tray(), dnd_enabled: payload });
    }
  });
  cleanup(stopDndSync);

  return (
    <View class="max-w-[720px] gap-4 px-6 pb-6 pt-4">
      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.notif.heading")}</Text>
        <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
        <If when={!ready() && failed()}><ErrorState message="Chưa tải được dữ liệu. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} /></If>
        <If when={ready()}>
          <Checkbox testID="settings-notif-enabled" checked={notifications().enabled}
            label={t("settings.notif.enabled")}
            onChange={(v) => { void saveSettings({ ...notifications(), enabled: v }); }} />
          <Checkbox testID="settings-notif-sound" checked={notifications().sound_enabled}
            label={t("settings.notif.sound")}
            onChange={(v) => { void saveSettings({ ...notifications(), sound_enabled: v }); }} />
          <Checkbox testID="settings-notif-privacy" checked={notifications().privacy_mode}
            label={t("settings.notif.privacy")}
            onChange={(v) => { void saveSettings({ ...notifications(), privacy_mode: v }); }} />
          <Checkbox testID="settings-notif-mute" checked={notifications().mute_groups}
            label={t("settings.notif.muteGroups")}
            onChange={(v) => { void saveSettings({ ...notifications(), mute_groups: v }); }} />
          <View class="my-1 border-t-[0.5px] border-edge" />
          <Checkbox testID="settings-tray-close" checked={tray().close_to_tray}
            label={t("settings.tray.closeToTray")}
            onChange={(v) => { void setTray({ ...tray(), close_to_tray: v }, () => Settings.setCloseToTray(v)); }} />
          <Checkbox testID="settings-tray-dnd" checked={tray().dnd_enabled}
            label={t("settings.tray.dnd")}
            onChange={(v) => { void setTray({ ...tray(), dnd_enabled: v }, () => Settings.setDoNotDisturb(v)); }} />
          <View class="flex-row items-center gap-2 pt-1">
            <Button testID="settings-test-notify" label={t("settings.notif.test")} disabled={testing() || !notifications().enabled}
              onPress={() => { void testNotification(); }} />
            <If when={tray().dnd_enabled}>
              <Text class="text-[13px] text-warning">{t("settings.tray.dndBanner")}</Text>
            </If>
          </View>
        </If>
      </View>

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.currency.heading")}</Text>
        <View class="flex-row gap-2">
          <Each of={["VND", "USD"]} key={(c) => c}>
            {(c) => (
              <Chip testID={`settings-currency-${c()}`} label={c()} selected={base() === c()} onPress={() => base.set(c())} />
            )}
          </Each>
        </View>
        <Input testID="settings-rate" value={rate()} placeholder={t("settings.currency.ratePlaceholder")}
          onValue={(v) => rate.set(v)} onSubmit={() => { void saveCurrency(); }} />
        <If when={formError() !== null}>
          <Text testID="settings-currency-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
        </If>
        <View class="flex-row justify-end">
          <Button testID="settings-currency-save" variant="primary" label={t("settings.currency.save")} disabled={busy()}
            onPress={() => { void saveCurrency(); }} />
        </View>
      </View>

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.language.heading")}</Text>
        <View class="flex-row gap-2">
          <Each of={LANGUAGES} key={(l) => l.id}>
            {(l) => (
              <Chip testID={`settings-lang-${l().id}`} label={l().label} selected={(ready() ? language() : appLanguage()) === l().id} onPress={() => { void chooseLanguage(l().id); }} />
            )}
          </Each>
        </View>
        <Text class="text-xs text-ink-secondary">{t("settings.language.hint")}</Text>
      </View>

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.chat.heading")}</Text>
        <Checkbox testID="settings-chat-pattern" checked={chatPattern()}
          label={t("settings.chat.pattern")}
          onChange={setChatPattern} />
        <Text class="text-xs text-ink-secondary">{t("settings.chat.patternHint")}</Text>
        <Checkbox testID="settings-show-recalled-original" checked={showRecalledOriginal()}
          label={t("settings.chat.showRecalledOriginal")}
          onChange={setShowRecalledOriginal} />
        <Text class="text-xs text-ink-secondary">{t("settings.chat.showRecalledOriginalHint")}</Text>
      </View>

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.autostart.heading")}</Text>
        <If when={autostartSupported()}>
          <Checkbox testID="settings-autostart" checked={autostart()}
            label={t("settings.autostart.label")}
            onChange={(v) => { void saveAutostart(v); }} />
        </If>
        <If when={!autostartSupported()}>
          <Text testID="settings-autostart-unsupported" class="text-[13px] text-ink-secondary">
            {t("settings.autostart.unsupported")}
          </Text>
        </If>
      </View>

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.update.heading")}</Text>
        <Text testID="settings-update-status" class="text-[13px] text-ink-secondary">{updateStatusText()}</Text>
        <If when={updaterState().availableVersion !== null}>
          <Text class="text-[13px] text-ink">{`Phiên bản v${updaterState().availableVersion ?? ""}: ${updaterState().releaseNotes ?? ""}`}</Text>
          <View class="flex-row justify-end">
            <Button testID="settings-update-install" label={t("settings.update.install")}
              disabled={updateBusy()} onPress={openUpdateModal} />
          </View>
        </If>
        <View class="flex-row justify-end">
          <Button testID="settings-update-check" label={t("settings.update.check")} disabled={updateBusy()}
            onPress={() => { void checkUpdates(); }} />
        </View>
      </View>

      <BackupRestoreCard />

      <StorageManagementCard />

      <View class={`gap-3 p-4 ${CARD}`}>
        <Text class="text-[15px] font-semibold text-ink">{t("settings.engine.heading")}</Text>
        <Text testID="settings-engine-status" class="text-[13px] text-ink-secondary">{engineStateLabel(engineState())}</Text>
        <If when={engineRestarts() > 0}>
          <Text testID="settings-engine-restarts" class="text-[13px] text-ink-secondary">{`Đã tự khởi động lại ${engineRestarts()} lần.`}</Text>
        </If>
        <If when={engineProblem() !== null}>
          <Text testID="settings-engine-problem" class="text-[13px] text-danger">{engineProblem() ?? ""}</Text>
        </If>
        <View class="flex-row justify-end gap-2">
          <Button testID="settings-engine-stop" label={t("settings.engine.stop")}
            disabled={!engineCanStop(engineState())} onPress={() => { void stopEngine(); }} />
          <Button testID="settings-engine-start" label={engineState() === "dead" ? t("settings.engine.retry") : t("settings.engine.start")}
            disabled={!engineCanStart(engineState())}
            onPress={() => startEngine()} />
        </View>
      </View>
    </View>
  );
}

const QR_MAX_AUTO_REFRESH = 3;
const QR_LOGIN_FAILED = "Không đăng nhập được Zalo. Thử lại.";
const QR_REFRESHING = "Mã QR cũ đã hết hạn, đang tạo mã mới…";

/** Zalo accounts: list, verify, delete and the QR login dialog. */
/** What `zalo.verify_session` answers. `runtime_status` is optional: older workers only send `is_valid` + `error_message`. */
type ZaloVerifyResult = { is_valid?: boolean; error_message?: string | null; runtime_status?: string | null };

/**
 * RS #424: the "đang hoạt động bình thường" toast is allowed only when the check and the card agree: login valid, runtime
 * connected and no error left on the card or in the answer. Anything else must not show a green success.
 */
export function zaloVerifyIsHealthy(
  res: ZaloVerifyResult | null | undefined,
  latest: { authStatus?: string | null; runtimeStatus?: string | null; lastError?: string | null; authError?: string | null } | undefined,
): boolean {
  if (res?.is_valid === false) return false;
  if (latest?.authStatus !== "valid") return false;
  const runtime = latest?.runtimeStatus ?? res?.runtime_status ?? null;
  if (runtime !== "connected") return false;
  for (const err of [latest?.authError, latest?.lastError]) {
    if (typeof err === "string" && err.trim() !== "") return false;
  }
  const resErr = res?.error_message;
  return !(typeof resErr === "string" && resErr.trim() !== "");
}

function ZaloAccounts() {
  const accounts = signal<ZaloAccount[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const busy = signal(false);
  const removing = signal<ZaloAccount | null>(null);
  const qrOpen = signal(false);
  const qrImage = signal<string | null>(null);
  const qrStatus = signal("Đang kết nối Zalo…");
  const qrError = signal<string | null>(null);
  const starting = signal(false);
  const reconnecting = signal<string | null>(null);

  const load = async () => {
    try {
      await startCore();
      accounts.set((await Zalo.accounts()) as ZaloAccount[]);
      ready.set(true);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const verify = async (account: ZaloAccount) => {
    if (busy()) return;
    busy.set(true);
    let res: ZaloVerifyResult | null | undefined;
    let ok = false;
    try {
      res = (await Zalo.verifySession(account.accountKey)) as typeof res;
      ok = true;
    } catch (e) {
      report(e, { refresh: () => { void load(); } });
    } finally {
      busy.set(false);
    }
    await load();
    if (!ok) return;
    const latest = accounts().find((x) => x.accountKey === account.accountKey);
    const errText = localizeChannelError(res?.error_message);
    // A failed check is "expired" only when the login says so; a network drop keeps `authStatus` valid and carries its own message.
    const isExpired =
      latest?.authStatus === "expired" ||
      (res?.is_valid === false && (errText === null || errText.toLowerCase().includes("hết hạn")));
    if (isExpired) {
      notify("Phiên Zalo đã hết hạn — bấm Kết nối lại để quét mã QR", "warning");
    } else if (res?.is_valid === false) {
      notify(errText ?? "Không kiểm tra được phiên Zalo. Kiểm tra mạng và thử lại.", "warning");
    } else if (zaloVerifyIsHealthy(res, latest)) {
      notify("Phiên Zalo đang hoạt động bình thường", "success");
    } else {
      // RS #424: the login is still valid but the card says "Đã ngắt" / shows a red error: never a green toast over it.
      const detail = localizeChannelError(latest?.lastError ?? res?.error_message);
      notify(
        detail !== null
          ? `Phiên Zalo còn hiệu lực nhưng kết nối đang bị ngắt — bấm Kết nối lại. ${detail}`
          : "Phiên Zalo còn hiệu lực nhưng kết nối đang bị ngắt — bấm Kết nối lại.",
        "warning",
      );
    }
  };

  const reconnect = async (account: ZaloAccount) => {
    if (reconnecting() !== null) return;
    // An expired login cannot be revived by the worker: one press goes straight to the QR dialog.
    if (account.authStatus === "expired") {
      notify("Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại", "warning");
      void startLogin();
      return;
    }
    reconnecting.set(account.accountKey);
    let expired = false;
    try {
      await Zalo.reconnect(account.accountKey);
      notify("Đã kết nối lại Zalo", "success");
    } catch (e) {
      if (isZaloAuthExpiredError(e)) {
        expired = true;
      } else {
        report(e, { refresh: () => { void load(); } });
      }
    } finally {
      reconnecting.set(null);
    }
    await load();
    if (expired) {
      notify("Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại", "warning");
      void startLogin();
    }
  };

  const confirmRemove = async () => {
    const account = removing();
    removing.set(null);
    if (!account) return;
    try {
      await Zalo.deleteSession(account.accountKey);
      notify("Đã gỡ phiên Zalo (lịch sử hội thoại vẫn được giữ nguyên)", "success");
    } catch (e) {
      report(e, { retry: () => { removing.set(account); } });
    }
    await load();
  };

  // RS #418: the QR dialog survives a temporary close, and a code that expires (100 s) is replaced by itself at most 3 times in a row.
  let autoRefreshes = 0;
  let expiredSeen = false;
  let finished = false;
  let declinedSeen = false;
  let disposed = false;

  const startLogin = async (auto = false) => {
    if (disposed) return;
    // A second press while a login is starting just reopens the dialog the person closed; the live code and status stay as they are.
    if (starting()) { qrOpen.set(true); return; }
    if (!auto) autoRefreshes = 0;
    expiredSeen = false;
    finished = false;
    declinedSeen = false;
    qrOpen.set(true);
    qrImage.set(null);
    qrError.set(null);
    qrStatus.set(auto ? QR_REFRESHING : "Đang kết nối Zalo…");
    starting.set(true);
    let again = false;
    try {
      await Zalo.startQrLogin();
      // The worker may end the login after an expiry event without an error; a dead code must not stay on screen.
      if (!finished && expiredSeen) again = onQrExpired();
    } catch (e) {
      if (disposed || finished) return;
      if (expiredSeen || isZaloQrExpiredError(e)) {
        // The worker answers an expired code with -311 right after `zalo-qr-expired`: that is not a failure, so no red text and no toast.
        again = onQrExpired();
      } else {
        if (qrError() === null) qrError.set(QR_LOGIN_FAILED);
        qrStatus.set("");
        // The worker's `-310` maps to `recall_not_allowed` (message recall) in the shared table; for a login it must never read as a recall failure.
        if (!declinedSeen) report(e, { retry: () => { void startLogin(); }, say: { recall_not_allowed: QR_LOGIN_FAILED } });
      }
    } finally {
      starting.set(false);
      if (!qrOpen()) {
        // The dialog was closed meanwhile: leave nothing stale for the next press.
        autoRefreshes = 0;
        qrImage.set(null);
        qrError.set(null);
        qrStatus.set("Đang kết nối Zalo…");
      }
    }
    if (again && !disposed && qrOpen()) void startLogin(true);
  };

  /** Handles an expired code: true when the dialog is open and a new code should be requested (max 3 times in a row). */
  const onQrExpired = (): boolean => {
    qrImage.set(null);
    if (!qrOpen()) return false;
    if (autoRefreshes < QR_MAX_AUTO_REFRESH) {
      autoRefreshes += 1;
      qrError.set(null);
      qrStatus.set(QR_REFRESHING);
      return true;
    }
    autoRefreshes = 0;
    qrError.set("Mã QR đã hết hạn nhiều lần. Bấm “Tạo mã mới” để thử lại.");
    qrStatus.set("");
    return false;
  };

  const closeQr = () => {
    qrOpen.set(false);
    // A login still waiting for the scan keeps its code and status, so reopening the dialog shows them at once.
    if (starting()) return;
    autoRefreshes = 0;
    qrImage.set(null);
    qrError.set(null);
    qrStatus.set("Đang kết nối Zalo…");
  };

  const stop = subscribeCoreEvents((name, payload) => {
    const live = qrOpen() || starting();
    if (name === "conversation-invalidated") {
      // The worker saw the session expire or the socket drop: the cards refresh by themselves.
      const p = payload as { channel?: string; reason?: string };
      if (p.channel === "zalo" && p.reason === "account_status") void load();
    } else if (name === "zalo-qr-code" && live) {
      const p = payload as { image_base64?: string; qr_path?: string };
      qrError.set(null);
      const inline = () => {
        if (!p.image_base64) return;
        qrImage.set(p.image_base64.startsWith("data:") ? p.image_base64 : `data:image/png;base64,${p.image_base64}`);
        qrStatus.set("Quét mã bằng ứng dụng Zalo trên điện thoại.");
      };
      if (typeof p.qr_path === "string" && p.qr_path !== "") {
        // RS-V4 #184: the engine writes the PNG under `<dataDir>/qr-spool`; TSX reads it and builds the data URL (no base64 over NDJSON).
        void (async () => {
          try {
            qrImage.set(await qrPngDataUrl(p.qr_path as string, await importDataDir()));
            qrStatus.set("Quét mã bằng ứng dụng Zalo trên điện thoại.");
          } catch {
            inline();
          }
        })();
      } else {
        inline();
      }
    } else if (name === "zalo-qr-scanned" && live) {
      const p = payload as { display_name?: string };
      autoRefreshes = 0;
      qrStatus.set(`Đã quét bởi ${p.display_name ?? "tài khoản"}. Xác nhận trên điện thoại.`);
    } else if (name === "zalo-qr-success") {
      // `starting()` is still true until `Zalo.startQrLogin()` returns: clear everything here, not through `closeQr`.
      finished = true;
      autoRefreshes = 0;
      qrOpen.set(false);
      qrImage.set(null);
      qrError.set(null);
      qrStatus.set("Đang kết nối Zalo…");
      notify("Đã thêm tài khoản Zalo", "success");
      void load();
    } else if (name === "zalo-qr-error" && live) {
      qrImage.set(null);
      // RS #420: the worker's diagnostic code ("mã -9 / API 18022") passes only through the allowlist; anything else becomes the generic sentence.
      qrError.set(zaloQrErrorMessage(payload));
      qrStatus.set("");
    } else if (name === "zalo-qr-expired" && live) {
      // The worker ends the login on expiry and answers -311: `startLogin` requests the fresh code once that call returns.
      expiredSeen = true;
      qrImage.set(null);
      qrError.set(null);
      qrStatus.set(QR_REFRESHING);
    } else if (name === "zalo-qr-declined" && live) {
      declinedSeen = true;
      qrImage.set(null);
      qrError.set("Bạn đã từ chối đăng nhập trên điện thoại.");
      qrStatus.set("");
    }
  });
  cleanup(() => { disposed = true; stop(); });

  void load();
  // RS #424: opening Cài đặt revives a Zalo worker that died of a transient failure (never after fatal exit / explicit stop).
  recoverZaloWorkerOnScreenOpen();
  const workerNotice = computed(() => zaloWorkerNotice(zaloWorkerState(), zaloWorkerPermanent()));

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between">
        <View class="gap-1">
          <Text class="text-[15px] font-semibold text-ink">Tài khoản Zalo</Text>
          <Text class="text-xs text-ink-secondary">Đăng nhập một lần, RSale giữ phiên và tự kết nối lại.</Text>
        </View>
        <View class="flex-row gap-2">
          <IconButton icon="refresh-cw" label="Làm mới" onPress={() => { void load(); }} />
          <Button testID="settings-zalo-add" variant="primary" label="Thêm tài khoản Zalo"
            onPress={() => { void startLogin(); }} />
        </View>
      </View>

      <If when={workerNotice() !== null}>
        <Text testID="settings-zalo-worker-notice" class="text-xs text-warning">{workerNotice() ?? ""}</Text>
      </If>
      <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
      <If when={!ready() && failed()}><ErrorState message="Chưa tải được danh sách. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} /></If>
      <If when={ready() && accounts().length === 0}>
        <EmptyState title="Chưa có tài khoản Zalo" hint="Bấm “Thêm tài khoản Zalo” rồi quét mã bằng ứng dụng Zalo." />
      </If>
      <View testID="settings-zalo-list" class="gap-2">
        <Each of={accounts()} key={(a) => a.accountKey}>
          {(a) => (
            <View testID={`settings-zalo-${a().accountKey}`} class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="truncate text-[13px] font-medium text-ink">{a().displayName?.trim() || a().accountKey}</Text>
                  <Text class="truncate font-mono text-xs text-ink-secondary">{a().accountKey}</Text>
                </View>
                <Badge label={authLabel(a().authStatus)} tone={authTone(a().authStatus)} />
                <If when={shouldShowRuntimeBadge(a().authStatus)}>
                  <Badge label={runtimeLabel(a().runtimeStatus)} tone={authTone(a().runtimeStatus)} />
                </If>
              </View>
              <If when={localizeChannelError(a().authError ?? a().lastError) !== null}>
                <Text testID={`settings-zalo-error-${a().accountKey}`} class="text-xs text-danger">{localizeChannelError(a().authError ?? a().lastError) ?? ""}</Text>
              </If>
              <View class="flex-row justify-end gap-2">
                <Button testID={`settings-zalo-reconnect-${a().accountKey}`} size="sm" label="Kết nối lại"
                  disabled={reconnecting() !== null} onPress={() => { void reconnect(a()); }} />
                <Button testID={`settings-zalo-verify-${a().accountKey}`} size="sm" label="Kiểm tra"
                  disabled={busy()} onPress={() => { void verify(a()); }} />
                <IconButton testID={`settings-zalo-del-${a().accountKey}`} icon="trash-2" label="Xoá tài khoản Zalo"
                  onPress={() => removing.set(a())} />
              </View>
            </View>
          )}
        </Each>
      </View>

      <Modal open={removing() !== null} title="Xoá tài khoản Zalo?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`Phiên “${removing()?.displayName ?? removing()?.accountKey ?? ""}” sẽ được gỡ khỏi máy này (lịch sử hội thoại và khách hàng vẫn được giữ nguyên).`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="settings-zalo-confirm-del" variant="destructive" label="Xoá"
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={qrOpen()} title="Thêm tài khoản Zalo" onClose={closeQr}>
        <View testID="settings-zalo-qr" class="items-center gap-3">
          <If when={qrError() !== null}>
            <Text testID="settings-zalo-qr-error" class="text-[13px] text-danger">{qrError() ?? ""}</Text>
          </If>
          <If when={qrImage() !== null}>
            <Image testID="settings-zalo-qr-image" src={qrImage() ?? ""} class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4" />
          </If>
          <Text class="text-[13px] text-ink-secondary">{qrStatus()}</Text>
          <View class="flex-row justify-end gap-2">
            <If when={qrError() !== null && !starting()}>
              <Button testID="settings-zalo-qr-retry" variant="primary" label="Tạo mã mới" onPress={() => { void startLogin(); }} />
            </If>
            <Button testID="settings-zalo-qr-close" label="Đóng" onPress={closeQr} />
          </View>
        </View>
      </Modal>
    </View>
  );
}

/** SMTP accounts: list, add/edit form with validation, connection test and delete. */
function SmtpAccounts() {
  const accounts = signal<SmtpAccount[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const formOpen = signal(false);
  const editingId = signal<number | null>(null);
  const name = signal("");
  const host = signal("");
  const port = signal("587");
  const username = signal("");
  const password = signal("");
  const fromEmail = signal("");
  const fromName = signal("");
  const security = signal<string>("STARTTLS");
  const formError = signal<string | null>(null);
  const saving = signal(false);
  const removing = signal<SmtpAccount | null>(null);
  const testResult = signal<string | null>(null);
  const testing = signal(false);

  const load = async () => {
    try {
      await startCore();
      const rows = (await Templates.smtpAccounts()) as SmtpAccount[];
      accounts.set(rows.filter((row) => typeof row.id === "number"));
      ready.set(true);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const openForm = (account?: SmtpAccount) => {
    editingId.set(account?.id ?? null);
    name.set(account?.name ?? "");
    host.set(account?.host ?? "");
    port.set(String(account?.port ?? 587));
    username.set(account?.username ?? "");
    password.set("");
    fromEmail.set(account?.from_email ?? "");
    fromName.set(account?.from_name ?? "");
    security.set(account?.security ?? "STARTTLS");
    formError.set(null);
    testResult.set(null);
    formOpen.set(true);
  };

  const submit = async () => {
    if (saving()) return;
    const problem = validateSmtp({ name: name(), host: host(), port: port(), fromEmail: fromEmail() });
    if (problem) { formError.set(problem); return; }
    formError.set(null);
    saving.set(true);
    const server: Record<string, unknown> = {
      name: name().trim(),
      host: host().trim(),
      port: Number(port()),
      username: username().trim(),
      password: password(),
      from_email: fromEmail().trim(),
      from_name: fromName().trim(),
      security: security(),
      created_at: new Date().toISOString(),
    };
    if (editingId() !== null) server.id = editingId();
    try {
      await Templates.saveSmtpServer(server);
      formOpen.set(false);
      notify("Đã lưu tài khoản email", "success");
      await load();
    } catch (e) {
      const f = report(e, { retry: () => { void submit(); } });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      saving.set(false);
    }
  };

  const test = async () => {
    if (testing()) return;
    if (host().trim() === "") { formError.set("Cần nhập SMTP host."); return; }
    const portValue = Number(port());
    if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
      formError.set("Cổng SMTP phải trong khoảng 1–65535.");
      return;
    }
    formError.set(null);
    testing.set(true);
    testResult.set(null);
    try {
      await Templates.testSmtpConnection(host().trim(), portValue);
      testResult.set(`Kết nối được ${host().trim()}:${portValue}.`);
      notify("Kết nối SMTP thành công", "success");
    } catch (e) {
      testResult.set("Không kết nối được tới SMTP.");
      report(e, { retry: () => { void test(); } });
    } finally {
      testing.set(false);
    }
  };

  const confirmRemove = async () => {
    const account = removing();
    removing.set(null);
    if (!account) return;
    try {
      await Templates.deleteSmtpServer(account.id);
      notify("Đã xoá tài khoản email", "success");
    } catch (e) {
      report(e, { retry: () => { removing.set(account); } });
    }
    await load();
  };

  void load();

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between">
        <View class="gap-1">
          <Text class="text-[15px] font-semibold text-ink">Tài khoản email</Text>
          <Text class="text-xs text-ink-secondary">Mật khẩu đã lưu không hiện lại trên màn này.</Text>
        </View>
        <View class="flex-row gap-2">
          <IconButton icon="refresh-cw" label="Làm mới" onPress={() => { void load(); }} />
          <Button testID="settings-smtp-add" variant="primary" label="Thêm tài khoản email"
            onPress={() => openForm()} />
        </View>
      </View>

      <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
      <If when={!ready() && failed()}><ErrorState message="Chưa tải được danh sách. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} /></If>
      <If when={ready() && accounts().length === 0}>
        <EmptyState title="Chưa có tài khoản SMTP" hint="Thêm tài khoản SMTP trước khi chạy chiến dịch email." />
      </If>
      <View class="gap-2">
        <Each of={accounts()} key={(a) => String(a.id)}>
          {(a) => (
            <View testID={`settings-smtp-${a().id}`} class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="truncate text-[13px] font-medium text-ink">{a().name}</Text>
                  <Text class="truncate text-xs text-ink-secondary">{`${a().host}:${a().port} · ${a().from_email}`}</Text>
                </View>
                <Badge label={a().security} tone="neutral" />
              </View>
              <View class="flex-row justify-end gap-2">
                <IconButton testID={`settings-smtp-edit-${a().id}`} icon="pencil" label="Chỉnh sửa tài khoản email"
                  onPress={() => openForm(a())} />
                <IconButton testID={`settings-smtp-del-${a().id}`} icon="trash-2" label="Xoá tài khoản email"
                  onPress={() => removing.set(a())} />
              </View>
            </View>
          )}
        </Each>
      </View>

      <Modal open={formOpen()} title={editingId() === null ? "Thêm tài khoản email" : "Sửa tài khoản email"}
        onClose={() => formOpen.set(false)} class="m-auto max-h-full w-[560px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <View class="gap-3">
          <Input testID="settings-smtp-name" value={name()} placeholder="Tên tài khoản (vd: SMTP chính)"
            onValue={(v) => name.set(v)} />
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-host" value={host()} placeholder="smtp.example.com"
              onValue={(v) => host.set(v)} /></View>
            <View class="w-[120px]"><Input testID="settings-smtp-port" value={port()} placeholder="587"
              onValue={(v) => port.set(v)} /></View>
          </View>
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-username" value={username()} placeholder="Username"
              onValue={(v) => username.set(v)} /></View>
            <View class="flex-1">
              <Input testID="settings-smtp-password" masked value={password()} placeholder={editingId() === null ? "Mật khẩu" : "Để trống giữ mật khẩu cũ"} onValue={(v) => password.set(v)} />
            </View>
          </View>
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-from-name" value={fromName()} placeholder="Tên người gửi"
              onValue={(v) => fromName.set(v)} /></View>
            <View class="flex-1"><Input testID="settings-smtp-from-email" value={fromEmail()} placeholder="Email người gửi"
              onValue={(v) => fromEmail.set(v)} /></View>
          </View>
          <View class="flex-row gap-2">
            <Each of={SECURITY} key={(s) => s}>
              {(s) => (
                <Chip testID={`settings-smtp-sec-${s()}`} label={s() === "NONE" ? "Không mã hoá" : s()} selected={security() === s()} onPress={() => security.set(s())} />
              )}
            </Each>
          </View>
          <If when={formError() !== null}>
            <Text testID="settings-smtp-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <If when={testResult() !== null}>
            <Text testID="settings-smtp-test-result" class="text-[13px] text-ink-secondary">{testResult() ?? ""}</Text>
          </If>
          <View class="flex-row items-center justify-between gap-2">
            <Button testID="settings-smtp-test" size="sm" label="Kiểm tra kết nối" disabled={testing()}
              onPress={() => { void test(); }} />
            <View class="flex-row gap-2">
              <Button label="Huỷ" onPress={() => formOpen.set(false)} />
              <Button testID="settings-smtp-save" variant="primary" label="Lưu" disabled={saving()}
                onPress={() => { void submit(); }} />
            </View>
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Xoá tài khoản email?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.name ?? ""}” sẽ bị xoá.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="settings-smtp-confirm-del" variant="destructive" label="Xoá"
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}

/** Facebook Pages: list, add with a manual token, and delete. */
function FacebookAccounts() {
  const accounts = signal<FacebookAccount[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const formOpen = signal(false);
  const pageId = signal("");
  const pageName = signal("");
  const token = signal("");
  const formError = signal<string | null>(null);
  const saving = signal(false);
  const removing = signal<FacebookAccount | null>(null);
  const discoverToken = signal("");
  const discovering = signal(false);
  const discovered = signal<DiscoveredPage[]>([]);
  const selectedPages = signal<Set<string>>(new Set());
  const savingPages = signal(false);

  const load = async () => {
    try {
      await startCore();
      accounts.set((await Facebook.accounts()) as FacebookAccount[]);
      ready.set(true);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const openForm = () => {
    pageId.set("");
    pageName.set("");
    token.set("");
    discoverToken.set("");
    discovered.set([]);
    selectedPages.set(new Set());
    formError.set(null);
    formOpen.set(true);
  };

  const submit = async () => {
    if (saving()) return;
    const problem = validateFacebook(pageId(), token());
    if (problem) { formError.set(problem); return; }
    formError.set(null);
    saving.set(true);
    try {
      await saveManualAccount({
        pageId: pageId().trim(),
        pageName: pageName().trim() || pageId().trim(),
        accessToken: token().trim(),
      });
      formOpen.set(false);
      notify("Đã lưu trang Facebook", "success");
      await load();
    } catch (e) {
      const f = report(e, { retry: () => { void submit(); }, say: sayFor(e) });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      saving.set(false);
    }
  };

  const discover = async () => {
    if (discovering()) return;
    const userToken = facebookTokenFromInput(discoverToken());
    if (userToken === null) {
      formError.set("Cần nhập access token hoặc URL chuyển hướng của Facebook.");
      return;
    }
    formError.set(null);
    discovering.set(true);
    try {
      const { pages, notice } = await discoverPagesChecked(userToken);
      discovered.set(pages);
      selectedPages.set(new Set(pages.map((p) => p.id)));
      if (pages.length === 0) formError.set("Token không trả về trang nào.");
      else if (notice) notify(notice, "warning");
    } catch (e) {
      discovered.set([]);
      const f = report(e, { retry: () => { void discover(); }, say: sayFor(e) });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      discovering.set(false);
    }
  };

  const togglePage = (id: string) => {
    const next = new Set(selectedPages());
    if (next.has(id)) next.delete(id); else next.add(id);
    selectedPages.set(next);
  };

  const saveDiscovered = async () => {
    if (savingPages()) return;
    const chosen = discovered().filter((p) => selectedPages().has(p.id));
    if (chosen.length === 0) { formError.set("Chọn ít nhất một trang để lưu."); return; }
    formError.set(null);
    savingPages.set(true);
    try {
      for (const page of chosen) {
        await saveDiscoveredPage(page);
        // A save spends the page's `pageRef`: drop it from the list so a retry after a later failure skips it.
        discovered.set(discovered().filter((p) => p.id !== page.id));
        const left = new Set(selectedPages());
        left.delete(page.id);
        selectedPages.set(left);
      }
      formOpen.set(false);
      notify("Đã lưu trang Facebook", "success");
      await load();
    } catch (e) {
      const f = report(e, { retry: () => { void saveDiscovered(); }, say: sayFor(e) });
      if (f.action === "fix") formError.set(f.message);
    } finally {
      savingPages.set(false);
    }
  };

  const confirmRemove = async () => {
    const account = removing();
    removing.set(null);
    if (!account) return;
    try {
      await Facebook.deleteAccount(account.pageId);
      notify("Đã xoá trang Facebook", "success");
    } catch (e) {
      report(e, { retry: () => { removing.set(account); } });
    }
    await load();
  };

  void load();

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between">
        <View class="gap-1">
          <Text class="text-[15px] font-semibold text-ink">Trang Facebook</Text>
          <Text class="text-xs text-ink-secondary">Kết nối bằng Page ID và access token; RSale kiểm tra token với Meta.</Text>
        </View>
        <View class="flex-row gap-2">
          <IconButton icon="refresh-cw" label="Làm mới" onPress={() => { void load(); }} />
          <Button testID="settings-fb-add" variant="primary" label="Thêm trang" onPress={openForm} />
        </View>
      </View>

      <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
      <If when={!ready() && failed()}><ErrorState message="Chưa tải được danh sách. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} /></If>
      <If when={ready() && accounts().length === 0}>
        <EmptyState title="Chưa có trang Facebook" hint="Bấm “Thêm trang” và dán Page ID cùng access token." />
      </If>
      <View class="gap-2">
        <Each of={accounts()} key={(a) => a.pageId}>
          {(a) => (
            <View testID={`settings-fb-${a().pageId}`} class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="truncate text-[13px] font-medium text-ink">{a().pageName?.trim() || a().pageId}</Text>
                  <Text class="truncate text-xs text-ink-secondary">{`ID: ${a().pageId}`}</Text>
                </View>
                <Badge label={tokenLabel(a().tokenStatus)} tone={authTone(a().tokenStatus)} />
                <If when={shouldShowRuntimeBadge(a().tokenStatus)}>
                  <Badge label={runtimeLabel(a().runtimeStatus)} tone={authTone(a().runtimeStatus)} />
                </If>
              </View>
              <If when={localizeChannelError(a().lastError) !== null}>
                <Text testID={`settings-fb-error-${a().pageId}`} class="text-xs text-danger">{localizeChannelError(a().lastError) ?? ""}</Text>
              </If>
              <View class="flex-row justify-end gap-2">
                <IconButton testID={`settings-fb-del-${a().pageId}`} icon="trash-2" label="Xoá trang Facebook"
                  onPress={() => removing.set(a())} />
              </View>
            </View>
          )}
        </Each>
      </View>

      <Modal open={formOpen()} title="Thêm trang Facebook" onClose={() => formOpen.set(false)}
        class="m-auto h-[640px] max-h-full w-[620px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg">
        <Scroll class="min-h-0 flex-1"><View class="gap-3">
          <View class="gap-2 rounded-[8px] bg-inset p-3">
            <Text class="text-[13px] font-medium text-ink">Tìm trang từ token</Text>
            <Text class="text-xs text-ink-secondary">
              Dán access token của người dùng hoặc URL chuyển hướng sau khi đăng nhập Meta.
            </Text>
            <Input testID="settings-fb-discover-token" masked value={discoverToken()} placeholder="Access token hoặc URL chuyển hướng" onValue={(v) => discoverToken.set(v)} />
            <View class="flex-row justify-end">
              <Button testID="settings-fb-discover" size="sm" label="Tìm trang" disabled={discovering()}
                onPress={() => { void discover(); }} />
            </View>
            <If when={discovered().length > 0}>
              <View class="gap-1">
                <Each of={discovered()} key={(p) => p.id}>
                  {(p) => (
                    <Checkbox testID={`settings-fb-page-${p().id}`} checked={selectedPages().has(p().id)}
                      label={`${p().name} · ${p().id}`} onChange={() => togglePage(p().id)} />
                  )}
                </Each>
              </View>
              <View class="flex-row justify-end">
                <Button testID="settings-fb-save-pages" size="sm" label="Lưu trang đã chọn"
                  disabled={savingPages()} onPress={() => { void saveDiscovered(); }} />
              </View>
            </If>
          </View>
          <Text class="text-xs text-ink-secondary">Hoặc thêm thủ công:</Text>
          <Input testID="settings-fb-page" value={pageId()} placeholder="Page ID" onValue={(v) => pageId.set(v)} />
          <Input testID="settings-fb-name" value={pageName()} placeholder="Tên trang (không bắt buộc)"
            onValue={(v) => pageName.set(v)} />
          <Input testID="settings-fb-token" masked value={token()} placeholder="Access token" onValue={(v) => token.set(v)} />
          <Text class="text-xs text-ink-secondary">Cần mạng để Meta kiểm tra token trước khi lưu.</Text>
          <If when={formError() !== null}>
            <Text testID="settings-fb-error" class="text-[13px] text-danger">{formError() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button label="Huỷ" onPress={() => formOpen.set(false)} />
            <Button testID="settings-fb-save" variant="primary" label="Lưu" disabled={saving()}
              onPress={() => { void submit(); }} />
          </View>
        </View></Scroll>
      </Modal>

      <Modal open={removing() !== null} title="Xoá trang Facebook?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">{`“${removing()?.pageName ?? removing()?.pageId ?? ""}” sẽ bị ngắt khỏi RSale.`}</Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="settings-fb-confirm-del" variant="destructive" label="Xoá"
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}

/** WhatsApp accounts: list, QR pairing dialog and disconnect. */
function WhatsAppAccounts() {
  const accounts = signal<WhatsAppAccount[]>([]);
  const directAccounts = signal<DirectChatAccount[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const qrOpen = signal(false);
  const qrStarting = signal(false);
  const qrRaw = signal<string | null>(null);
  const qrImage = signal<string | null>(null);
  const qrSequence = signal(0);
  const qrSeconds = signal(0);
  const qrError = signal<string | null>(null);
  const qrStatus = signal("Đang kết nối WhatsApp…");
  const attemptId = signal<string | null>(null);
  const removing = signal<WhatsAppAccount | null>(null);

  // Gate 0 B1 (RS #385): `ConversationNetwork.whatsappAccounts()` intentionally returns only
  // `connected`/`synced` rows (preserving outreach safety and #392/#394 lazy-spawn). Combine
  // with `Conversations.directChatAccounts()` (all enabled=1 Zalo/WA accounts) to surface
  // disconnected accounts that need a 1-time QR re-scan after upgrade or phone unlink.
  const reauthAccounts = computed<WhatsAppAccount[]>(() => {
    const connectedIds = new Set(accounts().map((a) => a.id));
    return directAccounts()
      .filter((a) => {
        if (a.channel !== "whatsapp") return false;
        if (connectedIds.has(a.id)) return false;
        const st = (a.connectionStatus ?? "").toLowerCase();
        return st !== "connected" && st !== "synced";
      })
      .map((a) => ({
        id: a.id,
        provider_account_key: `wa_${a.id}`,
        display_name: a.displayName ?? null,
        phone_number: null,
      }));
  });
  const hasAnyAccount = computed(() => accounts().length > 0 || reauthAccounts().length > 0);

  const load = async () => {
    try {
      await startCore();
      const [connected, direct] = await Promise.all([
        ConversationNetwork.whatsappAccounts() as Promise<WhatsAppAccount[]>,
        Conversations.directChatAccounts().catch(() => []) as Promise<DirectChatAccount[]>,
      ]);
      accounts.set(Array.isArray(connected) ? connected : []);
      directAccounts.set(Array.isArray(direct) ? direct : []);
      ready.set(true);
      failed.set(false);
    } catch (e) {
      failed.set(true);
      report(e, { retry: () => { void load(); } });
    }
  };

  const startLogin = async () => {
    if (qrStarting()) return;
    const attempt = `wa-settings-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    attemptId.set(attempt);
    qrOpen.set(true);
    qrRaw.set(null);
    qrImage.set(null);
    qrSequence.set(0);
    qrSeconds.set(0);
    qrError.set(null);
    qrStatus.set("Đang kết nối WhatsApp…");
    qrStarting.set(true);
    try {
      await ConversationNetwork.startWhatsappQr(attempt);
    } catch (e) {
      qrError.set("Không tạo được mã QR WhatsApp. Thử lại.");
      qrStatus.set("");
      report(e, { retry: () => { void startLogin(); } });
    } finally {
      qrStarting.set(false);
    }
  };

  const closeQr = () => {
    const attempt = attemptId();
    qrOpen.set(false);
    attemptId.set(null);
    qrRaw.set(null);
    qrImage.set(null);
    if (attempt) void ConversationNetwork.cancelWhatsappQr(attempt).catch(() => undefined);
  };

  const confirmRemove = async () => {
    const account = removing();
    removing.set(null);
    if (!account) return;
    try {
      await ConversationNetwork.disconnectWhatsappAccount(account.id);
      notify("Đã ngắt tài khoản WhatsApp", "success");
    } catch (e) {
      report(e, { retry: () => { removing.set(account); } });
    }
    await load();
  };

  const stop = subscribeCoreEvents((name, payload) => {
    if (name === "conversation-invalidated") {
      const p = payload as { channel?: string; reason?: string };
      if (p.channel === "whatsapp" && p.reason === "account_status") {
        void load();
      }
      return;
    }
    const attempt = attemptId();
    if (!attempt || !qrOpen()) return;
    if (name === "whatsapp-qr-code") {
      // The core serialises these payloads in camelCase (`WhatsAppQrCodePayload`, `#[serde(rename_all = "camelCase")]`);
      // the snake_case names are only a fallback for older frames.
      const p = payload as WhatsAppQrPayload;
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      const code = p.qrRaw ?? p.qr_raw;
      qrRaw.set(code ?? null);
      if (code) {
        // The core sends the code's content. RS-V4 #184: the engine draws it into a PNG under `qr-spool` and the shell
        // reads the file (`mediaBridge.ts`; no QR encoder in TSX).
        const raw = code;
        void (async () => {
          let image: string | null = null;
          try {
            image = (await ConversationNetwork.whatsappQrImage(raw)) as string;
          } catch {
            image = null;
          }
          // A newer code may have arrived while this one was being drawn.
          if (qrRaw() === raw) qrImage.set(image);
        })();
      } else {
        qrImage.set(null);
      }
      qrSeconds.set(p.expiresInSec ?? p.expires_in_sec ?? 0);
      qrSequence.set(p.sequence ?? 0);
      qrStatus.set("Mở WhatsApp → Thiết bị liên kết → Liên kết thiết bị, rồi quét mã.");
    } else if (name === "whatsapp-login-success") {
      const p = payload as { attemptId?: string; attempt_id?: string };
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      closeQr();
      notify("Đã kết nối WhatsApp", "success");
      void load();
    } else if (name === "whatsapp-login-error") {
      const p = payload as { attemptId?: string; attempt_id?: string; error?: string };
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      const detail = (localizeChannelError(typeof p.error === "string" ? p.error : null) ?? "").slice(0, 240);
      qrError.set(detail ? `Kết nối WhatsApp thất bại. Thử lại. (${detail})` : "Kết nối WhatsApp thất bại. Thử lại.");
      qrStatus.set("");
    }
  });
  cleanup(stop);

  void load();

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between">
        <View class="gap-1">
          <Text class="text-[15px] font-semibold text-ink">Tài khoản WhatsApp</Text>
          <Text class="text-xs text-ink-secondary">Quét mã một lần để nhận và gửi tin qua WhatsApp.</Text>
        </View>
        <View class="flex-row gap-2">
          <IconButton icon="refresh-cw" label="Làm mới" onPress={() => { void load(); }} />
          <Button testID="settings-wa-add" variant="primary" label="Thêm tài khoản WhatsApp"
            onPress={() => { void startLogin(); }} />
        </View>
      </View>

      <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
      <If when={!ready() && failed()}><ErrorState message="Chưa tải được danh sách. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} /></If>
      <If when={ready() && !hasAnyAccount()}>
        <EmptyState title="Chưa có tài khoản WhatsApp" hint="Bấm “Thêm tài khoản WhatsApp” rồi quét mã trên điện thoại." />
      </If>
      <If when={reauthAccounts().length > 0}>
        <View testID="settings-wa-reauth-list" class="gap-2">
          <Each of={reauthAccounts()} key={(a) => String(a.id)}>
            {(a) => (
              <View testID={`settings-wa-reauth-${a().id}`} class={`gap-2 border-warning/40 p-3 ${CARD}`}>
                <View class="flex-row items-center gap-2">
                  <View class="min-w-0 flex-1 gap-1">
                    <Text class="truncate text-[13px] font-medium text-ink">
                      {a().display_name?.trim() || `WhatsApp #${a().id}`}
                    </Text>
                    <Text class="text-xs text-ink-secondary">
                      Quét lại mã QR 1 lần để tiếp tục gửi/nhận — toàn bộ tin nhắn & khách hàng được giữ nguyên.
                    </Text>
                  </View>
                  <Badge label="Cần quét lại QR" tone="warning" />
                </View>
                <View class="flex-row justify-end gap-2">
                  <Button
                    testID={`settings-wa-reauth-del-${a().id}`}
                    variant="secondary"
                    size="sm"
                    label="Ngắt"
                    onPress={() => removing.set(a())}
                  />
                  <Button
                    testID={`settings-wa-reauth-qr-${a().id}`}
                    variant="primary"
                    size="sm"
                    label="Quét lại mã QR"
                    onPress={() => { void startLogin(); }}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>
      <View class="gap-2">
        <Each of={accounts()} key={(a) => String(a.id)}>
          {(a) => (
            <View testID={`settings-wa-${a().id}`} class={`gap-2 p-3 ${CARD}`}>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="truncate text-[13px] font-medium text-ink">
                    {a().display_name?.trim() || a().phone_number?.trim() || a().provider_account_key}
                  </Text>
                  <Text class="truncate font-mono text-xs text-ink-secondary">{a().phone_number ?? a().provider_account_key}</Text>
                </View>
                <Badge label="Đã kết nối" tone="success" />
              </View>
              <View class="flex-row justify-end">
                <IconButton testID={`settings-wa-del-${a().id}`} icon="trash-2" label="Ngắt kết nối WhatsApp"
                  onPress={() => removing.set(a())} />
              </View>
            </View>
          )}
        </Each>
      </View>

      <Modal open={qrOpen()} title="Kết nối WhatsApp" onClose={closeQr}>
        <View testID="settings-wa-qr" class="items-center gap-3">
          <If when={qrError() !== null}>
            <Text testID="settings-wa-qr-error" class="text-[13px] text-danger">{qrError() ?? ""}</Text>
          </If>
          <If when={qrImage() !== null}>
            <Image testID="settings-wa-qr-image" src={qrImage() ?? ""}
              class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4" />
          </If>
          <If when={qrImage() === null && qrRaw() !== null}>
            <View class="w-[360px] gap-1 rounded-[8px] border border-edge bg-app p-3">
              <Text class="text-xs font-medium text-ink">Nội dung mã QR</Text>
              <Text testID="settings-wa-qr-raw" class="text-xs font-mono text-ink-secondary">{qrRaw() ?? ""}</Text>
            </View>
          </If>
          <If when={qrRaw() !== null}>
            <Text class="text-xs text-ink-secondary">{`Mã #${qrSequence()} · còn ${qrSeconds()} giây`}</Text>
          </If>
          <Text class="text-[13px] text-ink-secondary">{qrStatus()}</Text>
          <View class="flex-row justify-end">
            <Button label="Đóng" onPress={closeQr} />
          </View>
        </View>
      </Modal>

      <Modal open={removing() !== null} title="Ngắt tài khoản WhatsApp?" onClose={() => removing.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            {`“${removing()?.display_name ?? removing()?.phone_number ?? removing()?.provider_account_key ?? ""}” sẽ ngừng nhận và gửi tin.`}
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removing.set(null)} />
            <Button testID="settings-wa-confirm-del" variant="destructive" label="Ngắt"
              onPress={() => { void confirmRemove(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}

/** Settings, part B: the channel accounts, one tab per channel. */
function AccountsSettings() {
  const channel = signal<"zalo" | "email" | "facebook" | "whatsapp" | "telegram">("zalo");
  const TABS = [
    { id: "zalo", label: "Zalo" },
    { id: "email", label: "Email" },
    { id: "facebook", label: "Facebook" },
    { id: "whatsapp", label: "WhatsApp" },
    { id: "telegram", label: "Telegram" },
  ] as const;

  return (
    <View class="max-w-[720px] gap-4 px-6 pb-6 pt-4">
      <View class="flex-row flex-wrap gap-2">
        <Each of={TABS} key={(t) => t.id}>
          {(t) => (
            <Chip testID={`settings-tab-${t().id}`} label={t().label} selected={channel() === t().id} onPress={() => channel.set(t().id)} />
          )}
        </Each>
      </View>
      <If when={channel() === "zalo"}><ZaloAccounts /></If>
      <If when={channel() === "email"}><SmtpAccounts /></If>
      <If when={channel() === "facebook"}><FacebookAccounts /></If>
      <If when={channel() === "whatsapp"}><WhatsAppAccounts /></If>
      <If when={channel() === "telegram"}><TelegramAccounts /></If>
    </View>
  );
}

/** Settings: notifications and currency on one tab, channel accounts on the other. */
export function SettingsScreen() {
  const tab = signal<"general" | "accounts">("general");
  return (
    <PageFrame title={t("settings.title")}>
      <View class="px-6">
        <Tabs label={t("settings.tabGroup")} value={tab()} onValue={(id) => tab.set(id as "general" | "accounts")}
          items={[
            { id: "general", label: t("settings.tabGeneral"), testID: "settings-tab-general" },
            { id: "accounts", label: t("settings.tabAccounts"), testID: "settings-tab-accounts" },
          ]} />
      </View>
      <Scroll class="min-h-0 flex-1">
        <If when={tab() === "general"}><GeneralSettings /></If>
        <If when={tab() === "accounts"}><AccountsSettings /></If>
      </Scroll>
    </PageFrame>
  );
}
