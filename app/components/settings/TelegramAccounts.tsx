import { computed, Image, cleanup, signal, Text, View } from "nsh";
import { ConversationNetwork, Conversations } from "../../stores/coreBridge";
import { subscribeCoreEvents } from "../../stores/coreEventSource";
import { coreDataDir, startCore } from "../../stores/core";
import { normalizeChannel } from "../../stores/channelRegistry";
import {
  formatTelegramCountdown,
  makeTelegramAttemptId,
  parseTelegramCodeSentEvent,
  parseTelegramFloodWaitEvent,
  parseTelegramLoginErrorEvent,
  parseTelegramLoginSuccessEvent,
  parseTelegramPasswordNeededEvent,
  parseTelegramQrEvent,
  safeTelegramErrorMessage,
  telegramApiConfigPath,
  validateTelegramApiConfig,
  validateTelegramCode,
  validateTelegramPassword,
  validateTelegramPhone,
  type TelegramLoginMode,
  type TelegramLoginPhase,
} from "../../stores/telegramLogin";
import { telegramWorkerNotice, telegramWorkerPermanent, telegramWorkerProblem, telegramWorkerState } from "../../stores/telegramWorker";
import { notify } from "../../stores/toast";
import { Badge, Button, CARD, Chip, EmptyState, ErrorState, IconButton, Input, LoadingState, Modal } from "../../ui";
import { ChannelBadge } from "../conversation/ChannelBadge";

interface TelegramAccountRow {
  id: number;
  channel: string;
  displayName?: string | null;
  phoneNumber?: string | null;
  phone_number?: string | null;
  connectionStatus?: string | null;
}

interface LocalAuthorizedEntry {
  row: TelegramAccountRow;
  /** DB account IDs already known before this login succeeded (used to prune temp cards once DB upsert lands). */
  knownDbIds: ReadonlySet<number>;
}

const QR_MAX_AUTO_REFRESH = 3;

function normPhoneDigits(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const digits = raw.replace(/[^0-9]/gu, "");
  return digits.length >= 5 ? digits : "";
}

function sameTelegramAccount(local: TelegramAccountRow, db: TelegramAccountRow): boolean {
  if (local.id === db.id) return true;
  const localPhone = normPhoneDigits(local.phoneNumber) || normPhoneDigits(local.displayName);
  const dbPhone = normPhoneDigits(db.phoneNumber) || normPhoneDigits(db.displayName);
  if (localPhone !== "" && dbPhone !== "" && localPhone === dbPhone) return true;
  const localName = (local.displayName ?? "").trim().toLowerCase();
  const dbName = (db.displayName ?? "").trim().toLowerCase();
  if (localName !== "" && dbName !== "" && localName === dbName) return true;
  return false;
}

function statusBadge(status: string | null | undefined): { label: string; tone: "success" | "warning" | "neutral" } {
  const s = (status ?? "").toLowerCase();
  if (s === "connected" || s === "synced" || s === "active") return { label: "Đã kết nối", tone: "success" };
  if (s === "connecting" || s === "degraded") return { label: "Đang kết nối", tone: "warning" };
  return { label: "Cần đăng nhập lại", tone: "warning" };
}

/**
 * RS #499 (M4): Telegram personal-account management & login UI (QR, Phone + OTP, mandatory 2FA,
 * FloodWait countdown, api_id/api_hash guidance & validation, cancel).
 *
 * Security invariants:
 * - 2FA password and `api_hash` inputs use `masked`.
 * - Password state is cleared immediately when submitted and whenever the modal closes/cancels/unmounts.
 * - Neither 2FA password nor `api_hash` is ever logged, toasted, or echoed in UI text.
 */
export function TelegramAccounts() {
  let disposed = false;

  const accounts = signal<TelegramAccountRow[]>([]);
  const localAuthorized = signal<LocalAuthorizedEntry[]>([]);
  const ready = signal(false);
  const failed = signal(false);
  const dataDirHint = signal<string | null>(null);

  // ---- Login modal state ----
  const modalOpen = signal(false);
  const mode = signal<TelegramLoginMode>("qr");
  const phase = signal<TelegramLoginPhase>("idle");
  const attemptId = signal<string | null>(null);
  const submitting = signal(false);
  const statusText = signal("Đang kết nối Telegram…");
  const errorText = signal<string | null>(null);
  const errorReason = signal<string | null>(null);
  const errorFatal = signal(false);

  // QR state
  const qrUrl = signal<string | null>(null);
  const qrImage = signal<string | null>(null);
  const qrSequence = signal(0);
  const qrRemainingSec = signal(0);
  let qrAutoRefreshes = 0;

  // Phone + OTP state
  const phoneInput = signal("");
  const sentPhone = signal("");
  const codeInput = signal("");

  // Mandatory 2FA state (always cleared right on submit & close)
  const passwordInput = signal("");
  const passwordHint = signal("");
  const passwordHasRecovery = signal(false);
  const passwordEmailPattern = signal("");

  // FloodWait state
  const floodRemainingSec = signal(0);
  const floodScope = signal("");
  const floodFatal = signal(false);

  // API config guidance & format check modal
  const apiModalOpen = signal(false);
  const apiIdInput = signal("");
  const apiHashInput = signal("");
  const apiFormError = signal<string | null>(null);
  const apiValidSummary = signal<string | null>(null);

  let qrTimer: ReturnType<typeof setInterval> | null = null;
  let qrRefreshGraceTimer: ReturnType<typeof setTimeout> | null = null;
  let floodTimer: ReturnType<typeof setInterval> | null = null;
  let activeStep: "qr" | "phone-input" | "code" | "password" = "qr";

  const stopQrTimer = () => {
    if (qrTimer !== null) {
      clearInterval(qrTimer);
      qrTimer = null;
    }
    if (qrRefreshGraceTimer !== null) {
      clearTimeout(qrRefreshGraceTimer);
      qrRefreshGraceTimer = null;
    }
  };

  const stopFloodTimer = () => {
    if (floodTimer !== null) {
      clearInterval(floodTimer);
      floodTimer = null;
    }
  };

  const wipeSecrets = () => {
    passwordInput.set("");
    codeInput.set("");
  };

  const startQrCountdown = (seconds: number, currentAttempt: string) => {
    stopQrTimer();
    const initial = Math.max(1, Math.floor(seconds));
    qrRemainingSec.set(initial);
    qrTimer = setInterval(() => {
      if (disposed || !modalOpen() || attemptId() !== currentAttempt || phase() !== "qr") {
        stopQrTimer();
        return;
      }
      const next = qrRemainingSec() - 1;
      if (next > 0) {
        qrRemainingSec.set(next);
        return;
      }
      qrRemainingSec.set(0);
      if (qrTimer !== null) {
        clearInterval(qrTimer);
        qrTimer = null;
      }
      if (qrAutoRefreshes < QR_MAX_AUTO_REFRESH) {
        qrAutoRefreshes += 1;
        statusText.set("Mã QR đã hết hạn, đang tự làm mới…");
        // Give `rsale-tg-worker`'s own qr_tick 3 s to push sequence+1 before starting a fresh attempt.
        qrRefreshGraceTimer = setTimeout(() => {
          qrRefreshGraceTimer = null;
          if (!disposed && modalOpen() && attemptId() === currentAttempt && phase() === "qr" && qrRemainingSec() === 0) {
            void beginQrAttempt(true);
          }
        }, 3000);
      } else {
        errorText.set("Mã QR đã hết hạn nhiều lần. Bấm “Tạo mã mới” để thử lại.");
        errorReason.set("expired");
        errorFatal.set(true);
        phase.set("error");
        statusText.set("");
      }
    }, 1000);
  };

  const startFloodCountdown = (seconds: number, scope: string, fatal: boolean) => {
    stopFloodTimer();
    const initial = Math.max(1, Math.ceil(seconds));
    floodScope.set(scope);
    floodFatal.set(fatal);
    floodRemainingSec.set(initial);
    floodTimer = setInterval(() => {
      if (disposed || !modalOpen()) {
        stopFloodTimer();
        return;
      }
      const next = floodRemainingSec() - 1;
      if (next > 0) {
        floodRemainingSec.set(next);
      } else {
        floodRemainingSec.set(0);
        stopFloodTimer();
      }
    }, 1000);
  };

  const clearAttemptUi = () => {
    stopQrTimer();
    stopFloodTimer();
    wipeSecrets();
    qrUrl.set(null);
    qrImage.set(null);
    qrSequence.set(0);
    qrRemainingSec.set(0);
    sentPhone.set("");
    passwordHint.set("");
    passwordHasRecovery.set(false);
    passwordEmailPattern.set("");
    floodRemainingSec.set(0);
    floodScope.set("");
    floodFatal.set(false);
    errorText.set(null);
    errorReason.set(null);
    errorFatal.set(false);
    submitting.set(false);
  };

  const cancelActiveAttempt = () => {
    const active = attemptId();
    attemptId.set(null);
    if (active !== null) {
      void ConversationNetwork.cancelTelegramLogin(active).catch(() => undefined);
    }
  };

  const visibleAccounts = computed<TelegramAccountRow[]>(() => {
    const rows = accounts();
    const extras = localAuthorized()
      .map((entry) => entry.row)
      .filter((local) => !rows.some((db) => sameTelegramAccount(local, db)));
    return [...rows, ...extras];
  });

  const load = async () => {
    try {
      await startCore();
      const [direct, dir] = await Promise.all([
        Conversations.directChatAccounts().catch(() => []) as Promise<TelegramAccountRow[]>,
        coreDataDir().catch(() => null),
      ]);
      if (disposed) return;
      const list: TelegramAccountRow[] = Array.isArray(direct)
        ? direct
            .filter((a) => normalizeChannel(a.channel) === "telegram")
            .map((a) => ({
              ...a,
              phoneNumber: a.phoneNumber ?? a.phone_number ?? null,
            }))
        : [];
      accounts.set(list);
      // PR #532 N1: prune temporary `localAuthorized` cards once DB `channel_accounts` reflects the account
      // (either by matching id/phoneNumber/displayName or when a brand-new DB row appears after login).
      const prevLocal = localAuthorized();
      if (prevLocal.length > 0 && list.length > 0) {
        const remaining = prevLocal.filter(
          (entry) =>
            !list.some((db) => sameTelegramAccount(entry.row, db) || !entry.knownDbIds.has(db.id)),
        );
        if (remaining.length !== prevLocal.length) localAuthorized.set(remaining);
      }
      if (typeof dir === "string" && dir.trim() !== "") dataDirHint.set(dir);
      ready.set(true);
      failed.set(false);
    } catch {
      if (disposed) return;
      failed.set(true);
    }
  };

  const beginQrAttempt = async (auto = false) => {
    if (disposed) return;
    if (!auto) qrAutoRefreshes = 0;
    cancelActiveAttempt();
    clearAttemptUi();
    activeStep = "qr";
    mode.set("qr");
    phase.set("connecting");
    statusText.set(auto ? "Mã QR cũ đã hết hạn, đang tạo mã mới…" : "Đang kết nối Telegram…");
    const nextAttempt = makeTelegramAttemptId("qr");
    attemptId.set(nextAttempt);
    submitting.set(true);
    try {
      await ConversationNetwork.startTelegramQr(nextAttempt);
    } catch (e) {
      if (disposed || attemptId() !== nextAttempt) return;
      attemptId.set(null);
      errorText.set(safeTelegramErrorMessage(e, "Không khởi tạo được đăng nhập QR Telegram. Vui lòng thử lại."));
      errorReason.set("start_failed");
      errorFatal.set(true);
      phase.set("error");
      statusText.set("");
    } finally {
      if (!disposed && attemptId() === nextAttempt) submitting.set(false);
    }
  };

  const openLoginModal = (initialMode: TelegramLoginMode = "qr") => {
    modalOpen.set(true);
    qrAutoRefreshes = 0;
    if (initialMode === "qr") {
      void beginQrAttempt(false);
    } else {
      cancelActiveAttempt();
      clearAttemptUi();
      activeStep = "phone-input";
      mode.set("phone");
      phase.set("phone-input");
      statusText.set("");
    }
  };

  const switchMode = (nextMode: TelegramLoginMode) => {
    if (mode() === nextMode && (phase() === "qr" || phase() === "phone-input" || phase() === "connecting")) return;
    if (nextMode === "qr") {
      void beginQrAttempt(false);
    } else {
      cancelActiveAttempt();
      clearAttemptUi();
      activeStep = "phone-input";
      mode.set("phone");
      phase.set("phone-input");
      statusText.set("");
    }
  };

  const submitPhone = async () => {
    if (submitting() || floodRemainingSec() > 0) return;
    const parsed = validateTelegramPhone(phoneInput());
    if (!parsed.ok) {
      errorText.set(parsed.error);
      errorReason.set("phone_invalid");
      errorFatal.set(false);
      return;
    }
    cancelActiveAttempt();
    clearAttemptUi();
    activeStep = "phone-input";
    mode.set("phone");
    phase.set("connecting");
    sentPhone.set(parsed.normalized);
    statusText.set(`Đang gửi mã xác nhận tới ${parsed.normalized}…`);
    const nextAttempt = makeTelegramAttemptId("phone");
    attemptId.set(nextAttempt);
    submitting.set(true);
    try {
      await ConversationNetwork.startTelegramPhone(nextAttempt, parsed.normalized);
    } catch (e) {
      if (disposed || attemptId() !== nextAttempt) return;
      attemptId.set(null);
      errorText.set(safeTelegramErrorMessage(e, "Không gửi được mã xác nhận Telegram. Vui lòng thử lại."));
      errorReason.set("start_failed");
      errorFatal.set(false);
      phase.set("phone-input");
      statusText.set("");
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const submitCode = async () => {
    const active = attemptId();
    if (submitting() || active === null || floodRemainingSec() > 0) return;
    const parsed = validateTelegramCode(codeInput());
    if (!parsed.ok) {
      errorText.set(parsed.error);
      errorReason.set("code_invalid");
      errorFatal.set(false);
      return;
    }
    const code = parsed.normalized;
    codeInput.set("");
    errorText.set(null);
    errorReason.set(null);
    errorFatal.set(false);
    phase.set("verifying");
    statusText.set("Đang xác minh mã OTP…");
    submitting.set(true);
    try {
      await ConversationNetwork.submitTelegramCode(active, code);
    } catch (e) {
      if (disposed || attemptId() !== active) return;
      errorText.set(safeTelegramErrorMessage(e, "Không xác minh được mã xác nhận. Vui lòng thử lại."));
      errorReason.set("code_invalid");
      errorFatal.set(false);
      phase.set("code");
      statusText.set("");
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const submitPassword = async () => {
    const active = attemptId();
    if (submitting() || active === null || floodRemainingSec() > 0) return;
    const rawPw = passwordInput();
    const check = validateTelegramPassword(rawPw);
    if (!check.ok) {
      errorText.set(check.error);
      errorReason.set("password_invalid");
      errorFatal.set(false);
      return;
    }
    // Security: clear the 2FA password signal immediately before awaiting any async RPC.
    passwordInput.set("");
    errorText.set(null);
    errorReason.set(null);
    errorFatal.set(false);
    phase.set("verifying");
    statusText.set("Đang xác thực mật khẩu 2 lớp…");
    submitting.set(true);
    try {
      await ConversationNetwork.submitTelegramPassword(active, rawPw);
    } catch (e) {
      if (disposed || attemptId() !== active) return;
      errorText.set(safeTelegramErrorMessage(e, "Không xác thực được mật khẩu 2 lớp. Vui lòng thử lại."));
      errorReason.set("password_invalid");
      errorFatal.set(false);
      phase.set("password");
      statusText.set("");
    } finally {
      if (!disposed) submitting.set(false);
    }
  };

  const cancelAndClose = () => {
    cancelActiveAttempt();
    clearAttemptUi();
    phase.set("idle");
    statusText.set("");
    modalOpen.set(false);
  };

  const retryLogin = () => {
    if (floodRemainingSec() > 0) return;
    if (mode() === "qr") {
      void beginQrAttempt(false);
    } else {
      cancelActiveAttempt();
      clearAttemptUi();
      activeStep = "phone-input";
      phase.set("phone-input");
      statusText.set("");
    }
  };

  const openApiModal = () => {
    apiFormError.set(null);
    apiValidSummary.set(null);
    apiHashInput.set("");
    apiModalOpen.set(true);
  };

  const closeApiModal = () => {
    apiIdInput.set("");
    apiHashInput.set("");
    apiFormError.set(null);
    apiValidSummary.set(null);
    apiModalOpen.set(false);
  };

  const validateApiForm = () => {
    const idVal = apiIdInput();
    const hashVal = apiHashInput();
    // Always wipe api_hash from signal state right after reading it.
    apiHashInput.set("");
    const check = validateTelegramApiConfig(idVal, hashVal);
    if (!check.ok) {
      apiValidSummary.set(null);
      apiFormError.set(check.error);
      return;
    }
    apiFormError.set(null);
    apiValidSummary.set(
      `Định dạng hợp lệ (api_id: ${check.apiId}, api_hash: đã kiểm tra 32 ký tự hex). Lưu tệp ${telegramApiConfigPath(dataDirHint())} với quyền 0600 hoặc đặt biến môi trường RUSTSALE_TG_API_ID và RUSTSALE_TG_API_HASH rồi thử kết nối lại.`,
    );
  };

  const stopEvents = subscribeCoreEvents((name, payload) => {
    if (disposed) return;
    if (name === "conversation-invalidated") {
      const p = payload as { channel?: string; reason?: string };
      if (normalizeChannel(p?.channel) === "telegram" && p?.reason === "account_status") {
        void load();
      }
      return;
    }
    const active = attemptId();
    if (!modalOpen() || active === null) return;

    if (name === "telegram-qr-code") {
      const ev = parseTelegramQrEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      errorText.set(null);
      errorReason.set(null);
      errorFatal.set(false);
      activeStep = "qr";
      phase.set("qr");
      qrUrl.set(ev.url);
      qrSequence.set(ev.sequence);
      statusText.set("Mở Telegram trên điện thoại → Cài đặt → Thiết bị → Liên kết thiết bị, rồi quét mã.");
      startQrCountdown(ev.expiresInSec, active);
      const url = ev.url;
      void (async () => {
        let img: string | null = null;
        try {
          img = (await ConversationNetwork.whatsappQrImage(url)) as string;
        } catch {
          img = null;
        }
        if (!disposed && qrUrl() === url) qrImage.set(img);
      })();
      return;
    }

    if (name === "telegram-code-sent") {
      const ev = parseTelegramCodeSentEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      stopQrTimer();
      errorText.set(null);
      errorReason.set(null);
      errorFatal.set(false);
      if (ev.phone !== "") sentPhone.set(ev.phone);
      activeStep = "code";
      phase.set("code");
      statusText.set("");
      return;
    }

    if (name === "telegram-password-needed") {
      const ev = parseTelegramPasswordNeededEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      stopQrTimer();
      wipeSecrets();
      errorText.set(null);
      errorReason.set(null);
      errorFatal.set(false);
      passwordHint.set(ev.hint);
      passwordHasRecovery.set(ev.hasRecovery);
      passwordEmailPattern.set(ev.emailPattern);
      activeStep = "password";
      phase.set("password");
      statusText.set("");
      return;
    }

    if (name === "telegram-login-success") {
      const ev = parseTelegramLoginSuccessEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      attemptId.set(null);
      clearAttemptUi();
      phase.set("idle");
      statusText.set("");
      modalOpen.set(false);
      const effectiveId = ev.accountId > 0 ? ev.accountId : ev.userId > 0 ? ev.userId : Date.now();
      const label = ev.phoneNumber || (ev.userId > 0 ? `Telegram #${ev.userId}` : "Tài khoản Telegram");
      const nextRow: TelegramAccountRow = {
        id: effectiveId,
        channel: "telegram",
        displayName: label,
        phoneNumber: ev.phoneNumber || null,
        connectionStatus: "connected",
      };
      const knownDbIds = new Set(accounts().map((r) => r.id));
      localAuthorized.set([
        ...localAuthorized().filter((entry) => !sameTelegramAccount(entry.row, nextRow)),
        { row: nextRow, knownDbIds },
      ]);
      notify("Đã kết nối tài khoản Telegram", "success");
      void load();
      return;
    }

    if (name === "telegram-login-error") {
      const ev = parseTelegramLoginErrorEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      wipeSecrets();
      errorText.set(ev.error);
      errorReason.set(ev.reason);
      errorFatal.set(ev.fatal);
      statusText.set("");
      if (ev.fatal) {
        stopQrTimer();
        attemptId.set(null);
        phase.set("error");
      } else {
        // Non-fatal failure: keep the active step so the person can retry immediately without restarting.
        if (ev.reason === "code_invalid") {
          activeStep = "code";
          phase.set("code");
        } else if (ev.reason === "password_invalid") {
          activeStep = "password";
          phase.set("password");
        } else if (ev.reason === "phone_invalid") {
          activeStep = "phone-input";
          phase.set("phone-input");
        } else {
          phase.set(activeStep);
        }
      }
      return;
    }

    if (name === "telegram-flood-wait") {
      const ev = parseTelegramFloodWaitEvent(payload);
      if (ev === null || ev.attemptId !== active) return;
      wipeSecrets();
      statusText.set("");
      startFloodCountdown(ev.seconds, ev.scope, ev.fatal);
      if (ev.fatal) {
        stopQrTimer();
        attemptId.set(null);
        phase.set("error");
      } else if (ev.scope === "password") {
        activeStep = "password";
        phase.set("password");
      } else if (ev.scope === "code") {
        activeStep = "code";
        phase.set("code");
      } else if (ev.scope === "phone") {
        activeStep = "phone-input";
        phase.set("phone-input");
      } else if (ev.scope === "qr") {
        activeStep = "qr";
        phase.set("qr");
      } else {
        phase.set(activeStep);
      }
    }
  });

  cleanup(() => {
    disposed = true;
    // PR #532 N2: cancel any in-flight Telegram login attempt if the component unmounts while modal is still open.
    if (modalOpen() || attemptId() !== null) {
      cancelActiveAttempt();
    }
    stopEvents();
    stopQrTimer();
    stopFloodTimer();
    wipeSecrets();
    apiHashInput.set("");
  });

  void load();

  const workerNotice = computed(() =>
    telegramWorkerNotice(telegramWorkerState(), telegramWorkerPermanent(), telegramWorkerProblem()),
  );
  const inStepLock = computed(() => phase() === "code" || phase() === "password" || phase() === "verifying");
  const isFloodBlocked = computed(() => floodRemainingSec() > 0);

  return (
    <View testID="settings-tg-section" class="gap-3">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2.5">
          <ChannelBadge channel="telegram" variant="glyph" testID="settings-tg-channel-icon" />
          <View class="gap-0.5">
            <Text class="text-[15px] font-semibold text-ink">Tài khoản Telegram</Text>
            <Text class="text-xs text-ink-secondary">Đăng nhập tài khoản cá nhân qua mã QR hoặc số điện thoại (hỗ trợ 2FA).</Text>
          </View>
        </View>
        <View class="flex-row items-center gap-2">
          <IconButton testID="settings-tg-refresh" icon="refresh-cw" label="Làm mới" onPress={() => { void load(); }} />
          <Button testID="settings-tg-api-btn" label="Cấu hình API" onPress={openApiModal} />
          <Button testID="settings-tg-add" variant="primary" label="Thêm tài khoản Telegram" onPress={() => openLoginModal("qr")} />
        </View>
      </View>

      <If when={workerNotice() !== null}>
        <Text testID="settings-tg-worker-notice" class="text-xs text-warning">{workerNotice() ?? ""}</Text>
      </If>

      <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
      <If when={!ready() && failed()}>
        <ErrorState message="Chưa tải được danh sách tài khoản Telegram. Kiểm tra kết nối rồi thử lại." onRetry={() => { void load(); }} />
      </If>
      <If when={ready() && visibleAccounts().length === 0}>
        <EmptyState
          title="Chưa có tài khoản Telegram"
          hint="Bấm “Thêm tài khoản Telegram” để quét mã QR hoặc nhập số điện thoại."
        />
      </If>

      <If when={visibleAccounts().length > 0}>
        <View testID="settings-tg-list" class="gap-2">
          <Each of={visibleAccounts()} key={(a) => String(a.id)}>
            {(a) => {
              const badge = () => statusBadge(a().connectionStatus);
              return (
                <View testID={`settings-tg-account-${a().id}`} class={`gap-2 p-3 ${CARD}`}>
                  <View class="flex-row items-center gap-2.5">
                    <ChannelBadge channel="telegram" variant="glyph" />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <Text class="truncate text-[13px] font-medium text-ink">
                        {a().displayName?.trim() || a().phoneNumber?.trim() || `Telegram #${a().id}`}
                      </Text>
                      <If when={Boolean(a().phoneNumber)}>
                        <Text class="truncate font-mono text-xs text-ink-secondary">{a().phoneNumber ?? ""}</Text>
                      </If>
                    </View>
                    <Badge label={badge().label} tone={badge().tone} />
                  </View>
                  <If when={badge().tone !== "success"}>
                    <View class="flex-row justify-end">
                      <Button testID={`settings-tg-relogin-${a().id}`} size="sm" label="Đăng nhập lại" onPress={() => openLoginModal("qr")} />
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      {/* ---- Login modal: QR + Phone/OTP + mandatory 2FA + FloodWait + API guide ---- */}
      <Modal
        testID="settings-tg-login-modal"
        open={modalOpen()}
        title="Đăng nhập Telegram"
        onClose={cancelAndClose}
        class="m-auto max-h-full w-[480px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
      >
        <View testID="settings-tg-login-body" class="gap-3">
          {/* Mode switch (QR vs Phone) */}
          <If when={!inStepLock()}>
            <View class="flex-row items-center gap-2">
              <Chip
                testID="settings-tg-mode-qr"
                label="Quét mã QR"
                selected={mode() === "qr"}
                onPress={() => switchMode("qr")}
              />
              <Chip
                testID="settings-tg-mode-phone"
                label="Số điện thoại"
                selected={mode() === "phone"}
                onPress={() => switchMode("phone")}
              />
            </View>
          </If>

          {/* FloodWait banner */}
          <If when={floodRemainingSec() > 0}>
            <View testID="settings-tg-flood-wait" class="gap-1 rounded-[8px] border border-warning/30 bg-warning/10 p-3">
              <Text class="text-[13px] font-medium text-warning">
                {`Telegram yêu cầu chờ ${formatTelegramCountdown(floodRemainingSec())} trước khi thử lại.`}
              </Text>
              <Text class="text-xs text-ink-secondary">
                Nút gửi sẽ tự mở lại khi hết thời gian chờ để tránh bị Telegram khóa tạm thời.
              </Text>
            </View>
          </If>

          {/* Error banner */}
          <If when={errorText() !== null}>
            <Text testID="settings-tg-error" class="text-[13px] text-danger">{errorText() ?? ""}</Text>
          </If>

          {/* Missing/invalid api_id + api_hash guide */}
          <If when={errorReason() === "api_config"}>
            <View testID="settings-tg-api-guide" class="gap-2 rounded-[8px] border border-edge bg-inset p-3">
              <Text class="text-[13px] font-medium text-ink">Hướng dẫn cấu hình Telegram API (api_id / api_hash)</Text>
              <Text class="text-xs text-ink-secondary">
                {`1. Đăng nhập my.telegram.org → API development tools để lấy api_id và api_hash.\n2. Tạo tệp ${telegramApiConfigPath(dataDirHint())} (quyền 0600) hoặc đặt biến môi trường RUSTSALE_TG_API_ID và RUSTSALE_TG_API_HASH.`}
              </Text>
              <View class="flex-row justify-end">
                <Button testID="settings-tg-open-api-guide" size="sm" label="Kiểm tra & nhập api_id / api_hash" onPress={openApiModal} />
              </View>
            </View>
          </If>

          {/* Connecting / Verifying status */}
          <If when={phase() === "connecting" || phase() === "verifying"}>
            <View testID="settings-tg-status-box" class="items-center gap-2 py-4">
              <Text testID="settings-tg-status" class="text-[13px] text-ink-secondary">{statusText()}</Text>
            </View>
          </If>

          {/* QR view */}
          <If when={phase() === "qr"}>
            <View testID="settings-tg-qr-panel" class="items-center gap-3">
              <If when={qrImage() !== null}>
                <Image
                  testID="settings-tg-qr-image"
                  src={qrImage() ?? ""}
                  class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4"
                />
              </If>
              <If when={qrImage() === null && qrUrl() !== null}>
                <View testID="settings-tg-qr-fallback" class="w-full gap-1 rounded-[8px] border border-edge bg-inset p-3">
                  <Text class="text-xs font-medium text-ink">Liên kết đăng nhập QR Telegram</Text>
                  <Text class="font-mono text-xs text-ink-secondary">{qrUrl() ?? ""}</Text>
                </View>
              </If>
              <Text testID="settings-tg-qr-countdown" class="text-xs font-medium tabular-nums text-ink-secondary">
                {qrRemainingSec() > 0
                  ? `Mã #${qrSequence()} · còn ${formatTelegramCountdown(qrRemainingSec())}`
                  : "Mã QR đã hết hạn, đang tự làm mới…"}
              </Text>
              <Text class="text-center text-[13px] text-ink-secondary">{statusText()}</Text>
            </View>
          </If>

          {/* Phone input step */}
          <If when={phase() === "phone-input"}>
            <View testID="settings-tg-phone-panel" class="gap-2.5">
              <Text class="text-xs text-ink-secondary">
                Nhập số điện thoại tài khoản Telegram kèm mã quốc gia (ví dụ +84901234567).
              </Text>
              <Input
                testID="settings-tg-phone-input"
                autoFocus
                value={phoneInput()}
                placeholder="+84901234567"
                onValue={(v) => phoneInput.set(v)}
                onSubmit={() => { void submitPhone(); }}
              />
            </View>
          </If>

          {/* OTP code step */}
          <If when={phase() === "code"}>
            <View testID="settings-tg-code-panel" class="gap-2.5">
              <Text testID="settings-tg-code-phone" class="text-[13px] text-ink">
                {`Nhập mã xác nhận Telegram đã gửi tới ${sentPhone() || phoneInput()}.`}
              </Text>
              <Input
                testID="settings-tg-code-input"
                autoFocus
                value={codeInput()}
                placeholder="Mã xác nhận (vd: 12345)"
                onValue={(v) => codeInput.set(v)}
                onSubmit={() => { void submitCode(); }}
              />
              <View class="flex-row justify-start">
                <Button
                  testID="settings-tg-back-phone"
                  variant="ghost"
                  size="sm"
                  label="Đổi số điện thoại"
                  disabled={submitting()}
                  onPress={() => switchMode("phone")}
                />
              </View>
            </View>
          </If>

          {/* Mandatory 2FA password step */}
          <If when={phase() === "password"}>
            <View testID="settings-tg-2fa-panel" class="gap-2.5">
              <View class="flex-row items-center gap-2">
                <Badge label="Xác thực 2 lớp (2FA)" tone="warning" />
              </View>
              <Text class="text-[13px] text-ink">
                Tài khoản Telegram này bật mật khẩu 2 lớp. Nhập mật khẩu để hoàn tất đăng nhập.
              </Text>
              <If when={passwordHint() !== ""}>
                <Text testID="settings-tg-2fa-hint" class="text-xs text-ink-secondary">
                  {`Gợi ý mật khẩu: ${passwordHint()}`}
                </Text>
              </If>
              <If when={passwordHasRecovery() && passwordEmailPattern() !== ""}>
                <Text testID="settings-tg-2fa-recovery" class="text-xs text-ink-secondary">
                  {`Email khôi phục: ${passwordEmailPattern()}`}
                </Text>
              </If>
              <Input
                testID="settings-tg-2fa-input"
                masked
                autoFocus
                value={passwordInput()}
                placeholder="Mật khẩu 2 lớp Telegram"
                onValue={(v) => passwordInput.set(v)}
                onSubmit={() => { void submitPassword(); }}
              />
              <Text class="text-xs text-ink-tertiary">
                Mật khẩu chỉ dùng để xác thực SRP với Telegram, không lưu và không ghi nhật ký.
              </Text>
            </View>
          </If>

          {/* Footer actions */}
          <View class="flex-row items-center justify-end gap-2 pt-1">
            <Button testID="settings-tg-cancel" label="Huỷ" onPress={cancelAndClose} />
            <If when={phase() === "qr"}>
              <Button
                testID="settings-tg-qr-refresh"
                label="Tạo mã mới"
                disabled={submitting() || isFloodBlocked()}
                onPress={() => { void beginQrAttempt(false); }}
              />
            </If>
            <If when={phase() === "phone-input"}>
              <Button
                testID="settings-tg-phone-submit"
                variant="primary"
                label="Gửi mã xác nhận"
                disabled={submitting() || isFloodBlocked()}
                onPress={() => { void submitPhone(); }}
              />
            </If>
            <If when={phase() === "code"}>
              <Button
                testID="settings-tg-code-submit"
                variant="primary"
                label="Xác nhận mã"
                disabled={submitting() || isFloodBlocked()}
                onPress={() => { void submitCode(); }}
              />
            </If>
            <If when={phase() === "password"}>
              <Button
                testID="settings-tg-2fa-submit"
                variant="primary"
                label="Xác nhận mật khẩu"
                disabled={submitting() || isFloodBlocked()}
                onPress={() => { void submitPassword(); }}
              />
            </If>
            <If when={phase() === "error" || errorFatal()}>
              <Button
                testID="settings-tg-retry"
                variant="primary"
                label="Thử lại"
                disabled={submitting() || isFloodBlocked()}
                onPress={retryLogin}
              />
            </If>
          </View>
        </View>
      </Modal>

      {/* ---- API configuration guidance & validation modal ---- */}
      <Modal
        testID="settings-tg-api-modal"
        open={apiModalOpen()}
        title="Cấu hình Telegram API (api_id & api_hash)"
        onClose={closeApiModal}
        class="m-auto max-h-full w-[520px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
      >
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            RSale kết nối trực tiếp MTProto nên cần api_id và api_hash từ my.telegram.org (mục API development tools). RSale không bao giờ ghi log hay lưu khóa bí mật dạng rõ trên giao diện.
          </Text>
          <View class="gap-1 rounded-[8px] border border-edge bg-inset p-3">
            <Text class="text-xs font-medium text-ink">Đường dẫn tệp cấu hình (quyền 0600)</Text>
            <Text testID="settings-tg-api-path" class="font-mono text-xs text-ink-secondary">
              {telegramApiConfigPath(dataDirHint())}
            </Text>
            <Text class="text-xs text-ink-tertiary">
              Hoặc đặt biến môi trường RUSTSALE_TG_API_ID và RUSTSALE_TG_API_HASH trước khi mở RSale.
            </Text>
          </View>
          <View class="gap-2">
            <Input
              testID="settings-tg-api-id"
              value={apiIdInput()}
              placeholder="api_id (số nguyên dương, vd: 123456)"
              onValue={(v) => apiIdInput.set(v)}
            />
            <Input
              testID="settings-tg-api-hash"
              masked
              value={apiHashInput()}
              placeholder="api_hash (32 ký tự hex — che ký tự)"
              onValue={(v) => apiHashInput.set(v)}
              onSubmit={validateApiForm}
            />
          </View>
          <If when={apiFormError() !== null}>
            <Text testID="settings-tg-api-error" class="text-[13px] text-danger">{apiFormError() ?? ""}</Text>
          </If>
          <If when={apiValidSummary() !== null}>
            <Text testID="settings-tg-api-valid" class="text-[13px] text-success">{apiValidSummary() ?? ""}</Text>
          </If>
          <View class="flex-row justify-end gap-2">
            <Button testID="settings-tg-api-close" label="Đóng" onPress={closeApiModal} />
            <Button testID="settings-tg-api-validate" variant="primary" label="Kiểm tra định dạng" onPress={validateApiForm} />
          </View>
        </View>
      </Modal>
    </View>
  );
}
