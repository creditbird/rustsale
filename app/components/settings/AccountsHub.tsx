import { cleanup, computed, Image, reduceMotion, Scroll, signal, Text, View } from "nsh";
import { Button as BaseButton, Menu, MenuItem } from "nsh/base";
import {
  BLUR_FLOAT,
  Button,
  Checkbox,
  Chip,
  EmptyState,
  ErrorState,
  FOCUS,
  Icon,
  IconButton,
  Input,
  LoadingState,
  Modal,
  POPUP,
  POPUP_FROM,
  POPUP_ITEM,
  POPUP_MOTION,
  PRESS_SCALE,
  Tabs,
} from "../../ui";
import type { BadgeTone } from "../../ui/Badge";
import { ConversationNetwork, Conversations, Facebook, Templates, Zalo } from "../../stores/coreBridge";
import { subscribeCoreEvents } from "../../stores/coreEventSource";
import { importDataDir, startCore } from "../../stores/core";
import {
  isZaloAuthExpiredError,
  isZaloQrExpiredError,
  localizeChannelError,
  shouldShowRuntimeBadge,
  zaloQrErrorMessage,
} from "../../stores/channelAccountStatus";
import { normalizeChannel } from "../../stores/channelRegistry";
import { recoverZaloWorkerOnScreenOpen, zaloWorkerNotice, zaloWorkerPermanent, zaloWorkerState } from "../../stores/zaloWorker";
import { qrPngDataUrl } from "../../stores/mediaSpool";
import { facebookTokenFromInput } from "../../stores/facebookToken";
import { type DiscoveredPage, discoverPagesChecked, sayFor, saveDiscoveredPage, saveManualAccount } from "../../stores/netEngine";
import { notify, report } from "../../stores/toast";
import {
  applyAccountStatusChangedEvent,
  loadManagedAccounts,
  managedAccounts,
  pauseAccount,
  refreshAccountHealth,
  resumeAccount,
  setAccountDefault,
  type ManagedAccount,
} from "../../stores/accounts";
import { AccountCard } from "./AccountCard";
import { AccountNicknameColorModal, AccountPostLoginModal, AccountSafetyModal } from "./AccountMetaModal";
import { TelegramAccounts } from "./TelegramAccounts";

export type AccountsHubTab = "all" | "zalo" | "whatsapp" | "telegram" | "email" | "facebook";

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

interface DirectChatAccountRow {
  id: number;
  channel: string;
  providerAccountKey?: string | null;
  displayName?: string | null;
  connectionStatus?: string | null;
}

type ZaloVerifyResult = { is_valid?: boolean; error_message?: string | null; runtime_status?: string | null };

const SECURITY = ["STARTTLS", "TLS", "NONE"] as const;
const QR_MAX_AUTO_REFRESH = 3;
const QR_LOGIN_FAILED = "Không đăng nhập được Zalo. Thử lại.";
const QR_REFRESHING = "Mã QR cũ đã hết hạn, đang tạo mã mới…";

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

export function validateSmtp(v: { name: string; host: string; port: string; fromEmail: string }): string | null {
  if (v.name.trim() === "") return "Cần nhập tên tài khoản.";
  if (v.host.trim() === "") return "Cần nhập SMTP host.";
  const port = Number(v.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "Cổng SMTP phải trong khoảng 1–65535.";
  if (v.fromEmail.trim() === "") return "Cần nhập email người gửi.";
  return null;
}

export function validateFacebook(pageId: string, token: string): string | null {
  if (pageId.trim() === "") return "Cần nhập Page ID.";
  if (token.trim() === "") return "Cần nhập access token.";
  return null;
}

/** Synthesizes a `ManagedAccount` view object when a channel list row has no matching Wave 1 `accounts.list` entry yet. */
function synthAccount(
  partial: Partial<ManagedAccount> & { id: number; channel: string; providerAccountKey: string; displayName: string },
): ManagedAccount {
  return {
    id: partial.id,
    channel: partial.channel,
    providerAccountKey: partial.providerAccountKey,
    displayName: partial.displayName,
    label: partial.label ?? null,
    colorTag: partial.colorTag ?? "slate",
    isDefault: partial.isDefault ?? false,
    enabled: partial.enabled ?? true,
    pausedAt: partial.pausedAt ?? null,
    proxyUrl: partial.proxyUrl ?? null,
    ratePolicyJson: partial.ratePolicyJson ?? "{}",
    healthJson: partial.healthJson ?? "{}",
    connectionStatus: partial.connectionStatus ?? "connected",
    workerRunning: partial.workerRunning ?? false,
    workerPid: partial.workerPid ?? 0,
    todayOutbound: partial.todayOutbound ?? 0,
    todayColdOutbound: partial.todayColdOutbound ?? 0,
    todayFailed: partial.todayFailed ?? 0,
    status: partial.status ?? "running",
  };
}

/**
 * RS #570 (Wave 2): Unified Accounts Hub (`SettingsScreen -> Tài khoản kênh`).
 * One place to view, filter, add, pause/resume, check health, set default, rename/color-tag, configure safety/proxy,
 * and cleanly disconnect accounts across Zalo, WhatsApp, Telegram, Email and Facebook.
 */
export function AccountsHub() {
  let disposed = false;

  const tab = signal<AccountsHubTab>("all");
  const ready = signal(false);
  const failed = signal(false);
  const busy = signal(false);

  // Per-channel detail datasets fused with `managedAccounts()` from `accounts.list` + `accounts.health`
  const zaloRows = signal<ZaloAccount[]>([]);
  const waConnected = signal<WhatsAppAccount[]>([]);
  const directRows = signal<DirectChatAccountRow[]>([]);
  const fbRows = signal<FacebookAccount[]>([]);
  const smtpRows = signal<SmtpAccount[]>([]);

  // Shared Wave 2 modals (rename/color, safety/proxy, post-login quick setup)
  const editingMeta = signal<ManagedAccount | null>(null);
  const editingSafety = signal<ManagedAccount | null>(null);
  const postLoginTarget = signal<{ id: number; channel: string; defaultLabel: string } | null>(null);
  const tgOpenLoginSeq = signal(0);

  // ---- Zalo login & remove state ----
  const removingZalo = signal<ZaloAccount | null>(null);
  const zaloQrOpen = signal(false);
  const zaloQrImage = signal<string | null>(null);
  const zaloQrStatus = signal("Đang kết nối Zalo…");
  const zaloQrError = signal<string | null>(null);
  const zaloStarting = signal(false);
  const zaloReconnecting = signal<string | null>(null);
  let zaloAutoRefreshes = 0;
  let zaloExpiredSeen = false;
  let zaloFinished = false;
  let zaloDeclinedSeen = false;

  // ---- WhatsApp login & remove state ----
  const waQrOpen = signal(false);
  const waQrStarting = signal(false);
  const waQrRaw = signal<string | null>(null);
  const waQrImage = signal<string | null>(null);
  const waQrSequence = signal(0);
  const waQrSeconds = signal(0);
  const waQrError = signal<string | null>(null);
  const waQrStatus = signal("Đang kết nối WhatsApp…");
  const waAttemptId = signal<string | null>(null);
  const removingWa = signal<WhatsAppAccount | null>(null);

  // ---- SMTP add/edit & remove state ----
  const smtpFormOpen = signal(false);
  const smtpEditingId = signal<number | null>(null);
  const smtpName = signal("");
  const smtpHost = signal("");
  const smtpPort = signal("587");
  const smtpUser = signal("");
  const smtpPass = signal("");
  const smtpFromEmail = signal("");
  const smtpFromName = signal("");
  const smtpSec = signal<string>("STARTTLS");
  const smtpFormError = signal<string | null>(null);
  const smtpSaving = signal(false);
  const smtpTesting = signal(false);
  const smtpTestResult = signal<string | null>(null);
  const removingSmtp = signal<SmtpAccount | null>(null);

  // ---- Facebook add & remove state ----
  const fbFormOpen = signal(false);
  const fbPageId = signal("");
  const fbPageName = signal("");
  const fbToken = signal("");
  const fbFormError = signal<string | null>(null);
  const fbSaving = signal(false);
  const removingFb = signal<FacebookAccount | null>(null);
  const fbDiscoverToken = signal("");
  const fbDiscovering = signal(false);
  const fbDiscovered = signal<DiscoveredPage[]>([]);
  const fbSelectedPages = signal<Set<string>>(new Set());
  const fbSavingPages = signal(false);

  // ---- Computed account lists & lookup maps ----

  const managedByKey = computed(() => {
    const byId = new Map<number, ManagedAccount>();
    const byChanKey = new Map<string, ManagedAccount>();
    for (const a of managedAccounts()) {
      byId.set(a.id, a);
      byChanKey.set(`${normalizeChannel(a.channel)}:${a.providerAccountKey}`, a);
    }
    return { byId, byChanKey };
  });

  const waReauthRows = computed<WhatsAppAccount[]>(() => {
    const connectedIds = new Set(waConnected().map((a) => a.id));
    return directRows()
      .filter((a) => {
        if (normalizeChannel(a.channel) !== "whatsapp") return false;
        if (connectedIds.has(a.id)) return false;
        const st = (a.connectionStatus ?? "").toLowerCase();
        return st !== "connected" && st !== "synced";
      })
      .map((a) => ({
        id: a.id,
        provider_account_key: a.providerAccountKey ?? `wa_${a.id}`,
        display_name: a.displayName ?? null,
        phone_number: null,
      }));
  });

  const tgDirectRows = computed<DirectChatAccountRow[]>(() =>
    directRows().filter((a) => normalizeChannel(a.channel) === "telegram"),
  );

  /** Extra Wave 1 `accounts.list` entries not already represented in the channel-specific detail lists. */
  const extraManagedForChannel = (ch: "zalo" | "whatsapp" | "telegram" | "email" | "messenger"): ManagedAccount[] => {
    const all = managedAccounts().filter((a) => normalizeChannel(a.channel) === ch && a.enabled !== false);
    if (ch === "zalo") {
      const seenKeys = new Set(zaloRows().map((z) => z.accountKey));
      return all.filter((a) => !seenKeys.has(a.providerAccountKey));
    }
    if (ch === "whatsapp") {
      const seenIds = new Set([...waConnected().map((w) => w.id), ...waReauthRows().map((w) => w.id)]);
      return all.filter((a) => !seenIds.has(a.id));
    }
    if (ch === "telegram") {
      const seenIds = new Set(tgDirectRows().map((t) => t.id));
      return all.filter((a) => !seenIds.has(a.id));
    }
    if (ch === "email") {
      const seenEmails = new Set(smtpRows().map((s) => `email:${s.from_email.toLowerCase()}`));
      return all.filter((a) => !seenEmails.has(a.providerAccountKey.toLowerCase()));
    }
    const seenFb = new Set(fbRows().map((f) => f.channelAccountId));
    return all.filter((a) => !seenFb.has(a.id));
  };

  const zaloManagedOf = (z: ZaloAccount): ManagedAccount => {
    const found =
      managedByKey().byChanKey.get(`zalo:${z.accountKey}`) ??
      managedAccounts().find(
        (m) =>
          normalizeChannel(m.channel) === "zalo" &&
          (m.providerAccountKey === z.accountKey ||
            (z.displayName && m.displayName === z.displayName)),
      );
    if (found) return found;
    return synthAccount({
      id: 0,
      channel: "zalo",
      providerAccountKey: z.accountKey,
      displayName: z.displayName?.trim() || z.accountKey,
      connectionStatus: z.authStatus === "valid" ? z.runtimeStatus : z.authStatus,
      workerRunning: z.authStatus === "valid" && z.runtimeStatus === "connected",
      status: z.authStatus === "valid" && z.runtimeStatus === "connected" ? "running" : "stopped",
    });
  };

  const waManagedOf = (w: WhatsAppAccount, isReauth: boolean): ManagedAccount => {
    const found = managedByKey().byId.get(w.id);
    if (found) return found;
    return synthAccount({
      id: w.id,
      channel: "whatsapp",
      providerAccountKey: w.provider_account_key,
      displayName: w.display_name?.trim() || w.phone_number?.trim() || w.provider_account_key,
      connectionStatus: isReauth ? "disconnected" : "connected",
      workerRunning: !isReauth,
      status: isReauth ? "stopped" : "running",
    });
  };

  const fbManagedOf = (f: FacebookAccount): ManagedAccount => {
    const found =
      managedByKey().byId.get(f.channelAccountId) ??
      managedByKey().byChanKey.get(`messenger:${f.pageId}`);
    if (found) return found;
    return synthAccount({
      id: f.channelAccountId,
      channel: "messenger",
      providerAccountKey: f.pageId,
      displayName: f.pageName?.trim() || f.pageId,
      connectionStatus: f.tokenStatus === "valid" ? f.runtimeStatus : f.tokenStatus,
      workerRunning: f.tokenStatus === "valid" && f.runtimeStatus === "connected",
      status: f.tokenStatus === "valid" && f.runtimeStatus === "connected" ? "running" : "stopped",
    });
  };

  const smtpManagedOf = (s: SmtpAccount): ManagedAccount => {
    const found = managedByKey().byChanKey.get(`email:email:${s.from_email.toLowerCase()}`);
    if (found) return found;
    return synthAccount({
      id: 0,
      channel: "email",
      providerAccountKey: s.from_email,
      displayName: s.name,
      connectionStatus: "connected",
      status: "running",
    });
  };

  const tgManagedOf = (t: DirectChatAccountRow): ManagedAccount => {
    const found = managedByKey().byId.get(t.id);
    if (found) return found;
    const online = (t.connectionStatus ?? "").toLowerCase() === "connected" || (t.connectionStatus ?? "").toLowerCase() === "synced";
    return synthAccount({
      id: t.id,
      channel: "telegram",
      providerAccountKey: t.providerAccountKey ?? `tg_${t.id}`,
      displayName: t.displayName?.trim() || `Telegram #${t.id}`,
      connectionStatus: t.connectionStatus ?? "disconnected",
      workerRunning: online,
      status: online ? "running" : "stopped",
    });
  };

  const totalAccountsCount = computed(() => {
    return (
      zaloRows().length +
      extraManagedForChannel("zalo").length +
      waConnected().length +
      waReauthRows().length +
      extraManagedForChannel("whatsapp").length +
      tgDirectRows().length +
      extraManagedForChannel("telegram").length +
      smtpRows().length +
      extraManagedForChannel("email").length +
      fbRows().length +
      extraManagedForChannel("messenger").length
    );
  });

  const filterTabs = computed(() => [
    { id: "all", label: `Tất cả (${totalAccountsCount()})`, testID: "settings-tab-all" },
    { id: "zalo", label: "Zalo", testID: "settings-tab-zalo" },
    { id: "whatsapp", label: "WhatsApp", testID: "settings-tab-whatsapp" },
    { id: "telegram", label: "Telegram", testID: "settings-tab-telegram" },
    { id: "email", label: "Email", testID: "settings-tab-email" },
    { id: "facebook", label: "Facebook", testID: "settings-tab-facebook" },
  ]);

  // ---- Data loading ----

  const loadAll = async () => {
    try {
      await startCore();
      const [z, wa, direct, fb, smtp] = await Promise.all([
        (Zalo.accounts() as Promise<ZaloAccount[]>).catch(() => [] as ZaloAccount[]),
        (ConversationNetwork.whatsappAccounts() as Promise<WhatsAppAccount[]>).catch(() => [] as WhatsAppAccount[]),
        (Conversations.directChatAccounts() as Promise<DirectChatAccountRow[]>).catch(() => [] as DirectChatAccountRow[]),
        (Facebook.accounts() as Promise<FacebookAccount[]>).catch(() => [] as FacebookAccount[]),
        (Templates.smtpAccounts() as Promise<SmtpAccount[]>).catch(() => [] as SmtpAccount[]),
        loadManagedAccounts({ includeDisabled: false }).catch(() => []),
      ]);
      if (disposed) return;
      zaloRows.set(Array.isArray(z) ? z : []);
      waConnected.set(Array.isArray(wa) ? wa : []);
      directRows.set(Array.isArray(direct) ? direct : []);
      fbRows.set(Array.isArray(fb) ? fb : []);
      smtpRows.set(Array.isArray(smtp) ? smtp.filter((r) => typeof r.id === "number") : []);
      ready.set(true);
      failed.set(false);
    } catch (e) {
      if (disposed) return;
      failed.set(true);
      report(e, { retry: () => { void loadAll(); } });
    }
  };

  // ---- Shared Wave 1 daemon account actions ----

  const handleTogglePause = async (acc: ManagedAccount) => {
    if (busy() || acc.id <= 0) return;
    busy.set(true);
    const paused = (acc.pausedAt !== null && acc.pausedAt !== "") || acc.status === "paused";
    try {
      if (paused) {
        await resumeAccount(acc.id);
        notify("Đã tiếp tục tài khoản", "success");
      } else {
        await pauseAccount(acc.id);
        notify("Đã tạm dừng tài khoản", "success");
      }
      await loadAll();
    } catch (e) {
      report(e, { retry: () => { void handleTogglePause(acc); } });
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const handleSetDefault = async (acc: ManagedAccount) => {
    if (busy() || acc.id <= 0) return;
    busy.set(true);
    try {
      await setAccountDefault(acc.id);
      notify("Đã đặt làm tài khoản mặc định", "success");
      await loadAll();
    } catch (e) {
      report(e, { retry: () => { void handleSetDefault(acc); } });
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  const handleCheckHealth = async (acc: ManagedAccount) => {
    if (busy() || acc.id <= 0) return;
    busy.set(true);
    try {
      await refreshAccountHealth(acc.id);
      notify("Đã cập nhật trạng thái tài khoản", "success");
    } catch (e) {
      report(e, { retry: () => { void handleCheckHealth(acc); } });
    } finally {
      if (!disposed) busy.set(false);
    }
  };

  // ---- Zalo actions ----

  const verifyZalo = async (account: ZaloAccount, managedId: number) => {
    if (busy()) return;
    busy.set(true);
    let res: ZaloVerifyResult | null | undefined;
    let ok = false;
    try {
      res = (await Zalo.verifySession(account.accountKey)) as typeof res;
      if (managedId > 0) void refreshAccountHealth(managedId).catch(() => undefined);
      ok = true;
    } catch (e) {
      report(e, { refresh: () => { void loadAll(); } });
    } finally {
      if (!disposed) busy.set(false);
    }
    await loadAll();
    if (!ok || disposed) return;
    const latest = zaloRows().find((x) => x.accountKey === account.accountKey);
    const errText = localizeChannelError(res?.error_message);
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
      const detail = localizeChannelError(latest?.lastError ?? res?.error_message);
      notify(
        detail !== null
          ? `Phiên Zalo còn hiệu lực nhưng kết nối đang bị ngắt — bấm Kết nối lại. ${detail}`
          : "Phiên Zalo còn hiệu lực nhưng kết nối đang bị ngắt — bấm Kết nối lại.",
        "warning",
      );
    }
  };

  const reconnectZalo = async (account: ZaloAccount) => {
    if (zaloReconnecting() !== null) return;
    if (account.authStatus === "expired") {
      notify("Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại", "warning");
      void startZaloLogin();
      return;
    }
    zaloReconnecting.set(account.accountKey);
    let expired = false;
    try {
      await Zalo.reconnect(account.accountKey);
      notify("Đã kết nối lại Zalo", "success");
    } catch (e) {
      if (isZaloAuthExpiredError(e)) {
        expired = true;
      } else {
        report(e, { refresh: () => { void loadAll(); } });
      }
    } finally {
      if (!disposed) zaloReconnecting.set(null);
    }
    await loadAll();
    if (expired && !disposed) {
      notify("Phiên Zalo đã hết hạn — vui lòng quét mã QR để đăng nhập lại", "warning");
      void startZaloLogin();
    }
  };

  const confirmRemoveZalo = async () => {
    const account = removingZalo();
    removingZalo.set(null);
    if (!account) return;
    try {
      await Zalo.deleteSession(account.accountKey);
      notify("Đã gỡ phiên Zalo (lịch sử hội thoại vẫn được giữ nguyên)", "success");
    } catch (e) {
      report(e, { retry: () => { removingZalo.set(account); } });
    }
    await loadAll();
  };

  const onZaloQrExpired = (): boolean => {
    zaloQrImage.set(null);
    if (!zaloQrOpen()) return false;
    if (zaloAutoRefreshes < QR_MAX_AUTO_REFRESH) {
      zaloAutoRefreshes += 1;
      zaloQrError.set(null);
      zaloQrStatus.set(QR_REFRESHING);
      return true;
    }
    zaloAutoRefreshes = 0;
    zaloQrError.set("Mã QR đã hết hạn nhiều lần. Bấm “Tạo mã mới” để thử lại.");
    zaloQrStatus.set("");
    return false;
  };

  const startZaloLogin = async (auto = false) => {
    if (disposed) return;
    if (zaloStarting()) {
      zaloQrOpen.set(true);
      return;
    }
    if (!auto) zaloAutoRefreshes = 0;
    zaloExpiredSeen = false;
    zaloFinished = false;
    zaloDeclinedSeen = false;
    zaloQrOpen.set(true);
    zaloQrImage.set(null);
    zaloQrError.set(null);
    zaloQrStatus.set(auto ? QR_REFRESHING : "Đang kết nối Zalo…");
    zaloStarting.set(true);
    let again = false;
    try {
      await Zalo.startQrLogin();
      if (!zaloFinished && zaloExpiredSeen) again = onZaloQrExpired();
    } catch (e) {
      if (disposed || zaloFinished) return;
      if (zaloExpiredSeen || isZaloQrExpiredError(e)) {
        again = onZaloQrExpired();
      } else {
        if (zaloQrError() === null) zaloQrError.set(QR_LOGIN_FAILED);
        zaloQrStatus.set("");
        if (!zaloDeclinedSeen) {
          report(e, { retry: () => { void startZaloLogin(); }, say: { recall_not_allowed: QR_LOGIN_FAILED } });
        }
      }
    } finally {
      if (!disposed) {
        zaloStarting.set(false);
        if (!zaloQrOpen()) {
          zaloAutoRefreshes = 0;
          zaloQrImage.set(null);
          zaloQrError.set(null);
          zaloQrStatus.set("Đang kết nối Zalo…");
        }
      }
    }
    if (again && !disposed && zaloQrOpen()) void startZaloLogin(true);
  };

  const closeZaloQr = () => {
    zaloQrOpen.set(false);
    if (zaloStarting()) return;
    zaloAutoRefreshes = 0;
    zaloQrImage.set(null);
    zaloQrError.set(null);
    zaloQrStatus.set("Đang kết nối Zalo…");
  };

  // ---- WhatsApp actions ----

  const startWaLogin = async () => {
    if (waQrStarting()) return;
    const attempt = `wa-settings-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    waAttemptId.set(attempt);
    waQrOpen.set(true);
    waQrRaw.set(null);
    waQrImage.set(null);
    waQrSequence.set(0);
    waQrSeconds.set(0);
    waQrError.set(null);
    waQrStatus.set("Đang kết nối WhatsApp…");
    waQrStarting.set(true);
    try {
      await ConversationNetwork.startWhatsappQr(attempt);
    } catch (e) {
      waQrError.set("Không tạo được mã QR WhatsApp. Thử lại.");
      waQrStatus.set("");
      report(e, { retry: () => { void startWaLogin(); } });
    } finally {
      if (!disposed) waQrStarting.set(false);
    }
  };

  const closeWaQr = () => {
    const attempt = waAttemptId();
    waQrOpen.set(false);
    waAttemptId.set(null);
    waQrRaw.set(null);
    waQrImage.set(null);
    if (attempt) void ConversationNetwork.cancelWhatsappQr(attempt).catch(() => undefined);
  };

  const confirmRemoveWa = async () => {
    const account = removingWa();
    removingWa.set(null);
    if (!account) return;
    try {
      await ConversationNetwork.disconnectWhatsappAccount(account.id);
      notify("Đã ngắt tài khoản WhatsApp (100% lịch sử hội thoại & khách hàng được giữ nguyên)", "success");
    } catch (e) {
      report(e, { retry: () => { removingWa.set(account); } });
    }
    await loadAll();
  };

  // ---- SMTP actions ----

  const openSmtpForm = (account?: SmtpAccount) => {
    smtpEditingId.set(account?.id ?? null);
    smtpName.set(account?.name ?? "");
    smtpHost.set(account?.host ?? "");
    smtpPort.set(String(account?.port ?? 587));
    smtpUser.set(account?.username ?? "");
    smtpPass.set("");
    smtpFromEmail.set(account?.from_email ?? "");
    smtpFromName.set(account?.from_name ?? "");
    smtpSec.set(account?.security ?? "STARTTLS");
    smtpFormError.set(null);
    smtpTestResult.set(null);
    smtpFormOpen.set(true);
  };

  const submitSmtp = async () => {
    if (smtpSaving()) return;
    const problem = validateSmtp({
      name: smtpName(),
      host: smtpHost(),
      port: smtpPort(),
      fromEmail: smtpFromEmail(),
    });
    if (problem) {
      smtpFormError.set(problem);
      return;
    }
    smtpFormError.set(null);
    smtpSaving.set(true);
    const server: Record<string, unknown> = {
      name: smtpName().trim(),
      host: smtpHost().trim(),
      port: Number(smtpPort()),
      username: smtpUser().trim(),
      password: smtpPass(),
      from_email: smtpFromEmail().trim(),
      from_name: smtpFromName().trim(),
      security: smtpSec(),
      created_at: new Date().toISOString(),
    };
    if (smtpEditingId() !== null) server.id = smtpEditingId();
    try {
      await Templates.saveSmtpServer(server);
      smtpFormOpen.set(false);
      notify("Đã lưu tài khoản email", "success");
      await loadAll();
    } catch (e) {
      const f = report(e, { retry: () => { void submitSmtp(); } });
      if (f.action === "fix") smtpFormError.set(f.message);
    } finally {
      if (!disposed) smtpSaving.set(false);
    }
  };

  const testSmtp = async () => {
    if (smtpTesting()) return;
    if (smtpHost().trim() === "") {
      smtpFormError.set("Cần nhập SMTP host.");
      return;
    }
    const portValue = Number(smtpPort());
    if (!Number.isInteger(portValue) || portValue < 1 || portValue > 65535) {
      smtpFormError.set("Cổng SMTP phải trong khoảng 1–65535.");
      return;
    }
    smtpFormError.set(null);
    smtpTesting.set(true);
    smtpTestResult.set(null);
    try {
      await Templates.testSmtpConnection(smtpHost().trim(), portValue);
      smtpTestResult.set(`Kết nối được ${smtpHost().trim()}:${portValue}.`);
      notify("Kết nối SMTP thành công", "success");
    } catch (e) {
      smtpTestResult.set("Không kết nối được tới SMTP.");
      report(e, { retry: () => { void testSmtp(); } });
    } finally {
      if (!disposed) smtpTesting.set(false);
    }
  };

  const confirmRemoveSmtp = async () => {
    const account = removingSmtp();
    removingSmtp.set(null);
    if (!account) return;
    try {
      await Templates.deleteSmtpServer(account.id);
      notify("Đã xoá tài khoản email (100% lịch sử hội thoại & khách hàng được giữ nguyên)", "success");
    } catch (e) {
      report(e, { retry: () => { removingSmtp.set(account); } });
    }
    await loadAll();
  };

  // ---- Facebook actions ----

  const openFbForm = () => {
    fbPageId.set("");
    fbPageName.set("");
    fbToken.set("");
    fbDiscoverToken.set("");
    fbDiscovered.set([]);
    fbSelectedPages.set(new Set());
    fbFormError.set(null);
    fbFormOpen.set(true);
  };

  const submitFb = async () => {
    if (fbSaving()) return;
    const problem = validateFacebook(fbPageId(), fbToken());
    if (problem) {
      fbFormError.set(problem);
      return;
    }
    fbFormError.set(null);
    fbSaving.set(true);
    try {
      await saveManualAccount({
        pageId: fbPageId().trim(),
        pageName: fbPageName().trim() || fbPageId().trim(),
        accessToken: fbToken().trim(),
      });
      fbFormOpen.set(false);
      notify("Đã lưu trang Facebook", "success");
      await loadAll();
    } catch (e) {
      const f = report(e, { retry: () => { void submitFb(); }, say: sayFor(e) });
      if (f.action === "fix") fbFormError.set(f.message);
    } finally {
      if (!disposed) fbSaving.set(false);
    }
  };

  const discoverFb = async () => {
    if (fbDiscovering()) return;
    const userToken = facebookTokenFromInput(fbDiscoverToken());
    if (userToken === null) {
      fbFormError.set("Cần nhập access token hoặc URL chuyển hướng của Facebook.");
      return;
    }
    fbFormError.set(null);
    fbDiscovering.set(true);
    try {
      const { pages, notice } = await discoverPagesChecked(userToken);
      fbDiscovered.set(pages);
      fbSelectedPages.set(new Set(pages.map((p) => p.id)));
      if (pages.length === 0) fbFormError.set("Token không trả về trang nào.");
      else if (notice) notify(notice, "warning");
    } catch (e) {
      fbDiscovered.set([]);
      const f = report(e, { retry: () => { void discoverFb(); }, say: sayFor(e) });
      if (f.action === "fix") fbFormError.set(f.message);
    } finally {
      if (!disposed) fbDiscovering.set(false);
    }
  };

  const toggleFbPage = (id: string) => {
    const next = new Set(fbSelectedPages());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    fbSelectedPages.set(next);
  };

  const saveDiscoveredFb = async () => {
    if (fbSavingPages()) return;
    const chosen = fbDiscovered().filter((p) => fbSelectedPages().has(p.id));
    if (chosen.length === 0) {
      fbFormError.set("Chọn ít nhất một trang để lưu.");
      return;
    }
    fbFormError.set(null);
    fbSavingPages.set(true);
    try {
      for (const page of chosen) {
        await saveDiscoveredPage(page);
        fbDiscovered.set(fbDiscovered().filter((p) => p.id !== page.id));
        const left = new Set(fbSelectedPages());
        left.delete(page.id);
        fbSelectedPages.set(left);
      }
      fbFormOpen.set(false);
      notify("Đã lưu trang Facebook", "success");
      await loadAll();
    } catch (e) {
      const f = report(e, { retry: () => { void saveDiscoveredFb(); }, say: sayFor(e) });
      if (f.action === "fix") fbFormError.set(f.message);
    } finally {
      if (!disposed) fbSavingPages.set(false);
    }
  };

  const confirmRemoveFb = async () => {
    const account = removingFb();
    removingFb.set(null);
    if (!account) return;
    try {
      await Facebook.deleteAccount(account.pageId);
      notify("Đã xoá trang Facebook (100% lịch sử hội thoại & khách hàng được giữ nguyên)", "success");
    } catch (e) {
      report(e, { retry: () => { removingFb.set(account); } });
    }
    await loadAll();
  };

  // ---- Realtime events ----

  const stopEvents = subscribeCoreEvents((name, payload) => {
    if (disposed) return;

    if (name === "account-status-changed") {
      const patched = applyAccountStatusChangedEvent(payload);
      if (!patched) void loadAll();
      return;
    }

    if (name === "conversation-invalidated") {
      const p = payload as { channel?: string; reason?: string };
      if (p?.reason === "account_status") {
        void loadAll();
      }
      return;
    }

    // Zalo QR events
    const zaloLive = zaloQrOpen() || zaloStarting();
    if (name === "zalo-qr-code" && zaloLive) {
      const p = payload as { image_base64?: string; qr_path?: string };
      zaloQrError.set(null);
      const inline = () => {
        if (!p.image_base64) return;
        zaloQrImage.set(p.image_base64.startsWith("data:") ? p.image_base64 : `data:image/png;base64,${p.image_base64}`);
        zaloQrStatus.set("Quét mã bằng ứng dụng Zalo trên điện thoại.");
      };
      if (typeof p.qr_path === "string" && p.qr_path !== "") {
        void (async () => {
          try {
            zaloQrImage.set(await qrPngDataUrl(p.qr_path as string, await importDataDir()));
            zaloQrStatus.set("Quét mã bằng ứng dụng Zalo trên điện thoại.");
          } catch {
            inline();
          }
        })();
      } else {
        inline();
      }
      return;
    }
    if (name === "zalo-qr-scanned" && zaloLive) {
      const p = payload as { display_name?: string };
      zaloAutoRefreshes = 0;
      zaloQrStatus.set(`Đã quét bởi ${p.display_name ?? "tài khoản"}. Xác nhận trên điện thoại.`);
      return;
    }
    if (name === "zalo-qr-success") {
      const p = payload as { channelAccountId?: number; accountId?: number; displayName?: string; display_name?: string } | null;
      zaloFinished = true;
      zaloAutoRefreshes = 0;
      zaloQrOpen.set(false);
      zaloQrImage.set(null);
      zaloQrError.set(null);
      zaloQrStatus.set("Đang kết nối Zalo…");
      notify("Đã thêm tài khoản Zalo", "success");
      const aid = Number(p?.channelAccountId ?? p?.accountId ?? 0);
      if (aid > 0) {
        postLoginTarget.set({
          id: aid,
          channel: "zalo",
          defaultLabel: p?.displayName ?? p?.display_name ?? `Zalo #${aid}`,
        });
      }
      void loadAll();
      return;
    }
    if (name === "zalo-qr-error" && zaloLive) {
      zaloQrImage.set(null);
      zaloQrError.set(zaloQrErrorMessage(payload));
      zaloQrStatus.set("");
      return;
    }
    if (name === "zalo-qr-expired" && zaloLive) {
      zaloExpiredSeen = true;
      zaloQrImage.set(null);
      zaloQrError.set(null);
      zaloQrStatus.set(QR_REFRESHING);
      return;
    }
    if (name === "zalo-qr-declined" && zaloLive) {
      zaloDeclinedSeen = true;
      zaloQrImage.set(null);
      zaloQrError.set("Bạn đã từ chối đăng nhập trên điện thoại.");
      zaloQrStatus.set("");
      return;
    }

    // WhatsApp QR events
    const attempt = waAttemptId();
    if (!attempt || !waQrOpen()) return;
    if (name === "whatsapp-qr-code") {
      const p = payload as WhatsAppQrPayload;
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      const code = p.qrRaw ?? p.qr_raw;
      waQrRaw.set(code ?? null);
      if (code) {
        const raw = code;
        void (async () => {
          let image: string | null = null;
          try {
            image = (await ConversationNetwork.whatsappQrImage(raw)) as string;
          } catch {
            image = null;
          }
          if (!disposed && waQrRaw() === raw) waQrImage.set(image);
        })();
      } else {
        waQrImage.set(null);
      }
      waQrSeconds.set(p.expiresInSec ?? p.expires_in_sec ?? 0);
      waQrSequence.set(p.sequence ?? 0);
      waQrStatus.set("Mở WhatsApp → Thiết bị liên kết → Liên kết thiết bị, rồi quét mã.");
    } else if (name === "whatsapp-login-success") {
      const p = payload as {
        attemptId?: string;
        attempt_id?: string;
        accountId?: number;
        channelAccountId?: number;
        pushName?: string | null;
        phoneNumber?: string | null;
      };
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      closeWaQr();
      notify("Đã kết nối WhatsApp", "success");
      const aid = Number(p.channelAccountId ?? p.accountId ?? 0);
      if (aid > 0) {
        postLoginTarget.set({
          id: aid,
          channel: "whatsapp",
          defaultLabel: (p.pushName ?? "").trim() || (p.phoneNumber ?? "").trim() || `WhatsApp #${aid}`,
        });
      }
      void loadAll();
    } else if (name === "whatsapp-login-error") {
      const p = payload as { attemptId?: string; attempt_id?: string; error?: string };
      const incoming = p.attemptId ?? p.attempt_id;
      if (incoming && incoming !== attempt) return;
      const detail = (localizeChannelError(typeof p.error === "string" ? p.error : null) ?? "").slice(0, 240);
      waQrError.set(detail ? `Kết nối WhatsApp thất bại. Thử lại. (${detail})` : "Kết nối WhatsApp thất bại. Thử lại.");
      waQrStatus.set("");
    }
  });

  cleanup(() => {
    disposed = true;
    stopEvents();
  });

  void loadAll();
  recoverZaloWorkerOnScreenOpen();
  const zaloNotice = computed(() => zaloWorkerNotice(zaloWorkerState(), zaloWorkerPermanent()));
  const addMenuPopupClass = () => (reduceMotion() ? `min-w-[200px] ${POPUP}` : `min-w-[200px] ${POPUP} ${POPUP_MOTION}`);

  const openTelegramAdd = () => {
    tab.set("telegram");
    tgOpenLoginSeq.set(tgOpenLoginSeq() + 1);
  };

  const sectionHeading = computed(() => {
    const t = tab();
    if (t === "zalo") return { title: "Tài khoản Zalo", hint: "Đăng nhập nhiều tài khoản Zalo độc lập (0 downtime khi thêm tài khoản mới)." };
    if (t === "whatsapp") return { title: "Tài khoản WhatsApp", hint: "Quét mã QR để thêm nhiều tài khoản WhatsApp song song." };
    if (t === "email") return { title: "Tài khoản email", hint: "Mật khẩu đã lưu không hiện lại trên màn này." };
    if (t === "facebook") return { title: "Trang Facebook", hint: "Kết nối bằng Page ID và access token; RSale kiểm tra token với Meta." };
    return { title: "Tài khoản kênh", hint: "Quản lý tập trung tất cả tài khoản Zalo, WhatsApp, Telegram, Email và Facebook." };
  });

  const showZalo = () => tab() === "all" || tab() === "zalo";
  const showWa = () => tab() === "all" || tab() === "whatsapp";
  const showTgInAll = () => tab() === "all";
  const showEmail = () => tab() === "all" || tab() === "email";
  const showFb = () => tab() === "all" || tab() === "facebook";

  const hasVisibleForTab = computed(() => {
    const t = tab();
    if (t === "all") return totalAccountsCount() > 0;
    if (t === "zalo") return zaloRows().length > 0 || extraManagedForChannel("zalo").length > 0;
    if (t === "whatsapp") return waConnected().length > 0 || waReauthRows().length > 0 || extraManagedForChannel("whatsapp").length > 0;
    if (t === "email") return smtpRows().length > 0 || extraManagedForChannel("email").length > 0;
    if (t === "facebook") return fbRows().length > 0 || extraManagedForChannel("messenger").length > 0;
    return true;
  });

  return (
    <View testID="settings-accounts-hub" class="max-w-[780px] gap-4 px-6 pb-6 pt-4">
      {/* Header + Primary CTA */}
      <View class="flex-row flex-wrap items-center justify-between gap-2">
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[15px] font-semibold text-ink">{sectionHeading().title}</Text>
          <Text class="text-xs text-ink-secondary">{sectionHeading().hint}</Text>
        </View>
        <View class="shrink-0 flex-row items-center gap-2">
          <IconButton
            testID="settings-accounts-refresh"
            icon="refresh-cw"
            label="Làm mới danh sách tài khoản"
            tooltip="Làm mới danh sách tài khoản"
            onPress={() => { void loadAll(); }}
          />

          {/* On `Tất cả`: primary CTA opens `<Menu>` to pick platform */}
          <If when={tab() === "all"}>
            <Menu
              placement="bottom"
              align="end"
              offset={6}
              margin={12}
              popupClass={addMenuPopupClass()}
              popupStyle={{ backdropFilter: BLUR_FLOAT }}
              popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
              popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
              backdropClass="bg-ink/40"
              trigger={
                <BaseButton
                  testID="settings-accounts-add"
                  accessibilityLabel="Thêm tài khoản"
                  class={`h-8 flex-row items-center gap-1.5 rounded-[8px] bg-ink px-3 cursor-pointer disabled:cursor-default hover:bg-ink/90 active:bg-ink/85 ${PRESS_SCALE} ${FOCUS}`}
                >
                  <Icon name="plus" size={14} class="tint-app" />
                  <Text class="text-[13px] font-medium text-app">Thêm tài khoản</Text>
                </BaseButton>
              }
            >
              <MenuItem
                testID="settings-add-menu-zalo"
                onSelect={() => { void startZaloLogin(); }}
                class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Icon name="channel-zalo" size={15} class="tint-accent-text" />
                <Text class="text-[13px] text-ink">Thêm tài khoản Zalo</Text>
              </MenuItem>
              <MenuItem
                testID="settings-add-menu-whatsapp"
                onSelect={() => { void startWaLogin(); }}
                class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Icon name="channel-whatsapp" size={15} class="tint-success" />
                <Text class="text-[13px] text-ink">Thêm tài khoản WhatsApp</Text>
              </MenuItem>
              <MenuItem
                testID="settings-add-menu-telegram"
                onSelect={openTelegramAdd}
                class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Icon name="send" size={15} class="tint-telegram-text" />
                <Text class="text-[13px] text-ink">Thêm tài khoản Telegram</Text>
              </MenuItem>
              <MenuItem
                testID="settings-add-menu-email"
                onSelect={() => openSmtpForm()}
                class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Icon name="mail" size={15} class="tint-warning" />
                <Text class="text-[13px] text-ink">Thêm tài khoản Email</Text>
              </MenuItem>
              <MenuItem
                testID="settings-add-menu-facebook"
                onSelect={openFbForm}
                class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
              >
                <Icon name="zap" size={15} class="tint-messenger-text" />
                <Text class="text-[13px] text-ink">Thêm trang Facebook</Text>
              </MenuItem>
            </Menu>
          </If>

          {/* On channel-specific tabs: direct Primary CTA opening that platform's add modal */}
          <If when={tab() === "zalo"}>
            <Button
              testID="settings-zalo-add"
              variant="primary"
              icon="plus"
              label="Thêm tài khoản Zalo"
              onPress={() => { void startZaloLogin(); }}
            />
          </If>
          <If when={tab() === "whatsapp"}>
            <Button
              testID="settings-wa-add"
              variant="primary"
              icon="plus"
              label="Thêm tài khoản WhatsApp"
              onPress={() => { void startWaLogin(); }}
            />
          </If>
          <If when={tab() === "email"}>
            <Button
              testID="settings-smtp-add"
              variant="primary"
              icon="plus"
              label="Thêm tài khoản email"
              onPress={() => openSmtpForm()}
            />
          </If>
          <If when={tab() === "facebook"}>
            <Button
              testID="settings-fb-add"
              variant="primary"
              icon="plus"
              label="Thêm trang"
              onPress={openFbForm}
            />
          </If>
        </View>
      </View>

      {/* Filter Tabs: Tất cả (N) · Zalo · WhatsApp · Telegram · Email · Facebook */}
      <Tabs
        label="Lọc tài khoản theo nền tảng"
        kind="pill"
        value={tab()}
        onValue={(id) => tab.set(id as AccountsHubTab)}
        items={filterTabs()}
      />

      {/* Quick post-login Nickname & Color step (non-blocking inline banner) */}
      <AccountPostLoginModal
        target={postLoginTarget}
        onClose={() => postLoginTarget.set(null)}
        onDone={() => { void loadAll(); }}
      />

      {/* Dedicated Telegram tab preserves full TelegramAccounts flows (QR / Phone / OTP / 2FA / FloodWait) */}
      <If when={tab() === "telegram"}>
        <TelegramAccounts
          openLoginSeq={tgOpenLoginSeq}
          onPostLogin={(target) => postLoginTarget.set(target)}
          onEditMeta={(acc) => editingMeta.set(acc)}
          onEditSafety={(acc) => editingSafety.set(acc)}
          onAccountsChanged={() => { void loadAll(); }}
        />
      </If>

      {/* Unified cards for `all` and `zalo` / `whatsapp` / `email` / `facebook` tabs */}
      <If when={tab() !== "telegram"}>
        <View class="gap-3">
          <If when={showZalo() && zaloNotice() !== null}>
            <Text testID="settings-zalo-worker-notice" class="text-xs text-warning">{zaloNotice() ?? ""}</Text>
          </If>

          <If when={!ready() && !failed()}><LoadingState rows={2} /></If>
          <If when={!ready() && failed()}>
            <ErrorState message="Chưa tải được danh sách. Kiểm tra kết nối rồi thử lại." onRetry={() => { void loadAll(); }} />
          </If>

          <If when={ready() && !hasVisibleForTab()}>
            <If when={tab() === "all"}>
              <EmptyState
                title="Chưa có tài khoản kênh nào"
                hint="Bấm “Thêm tài khoản” để kết nối Zalo, WhatsApp, Telegram, Email hoặc Facebook."
              />
            </If>
            <If when={tab() === "zalo"}>
              <EmptyState title="Chưa có tài khoản Zalo" hint="Bấm “Thêm tài khoản Zalo” rồi quét mã bằng ứng dụng Zalo." />
            </If>
            <If when={tab() === "whatsapp"}>
              <EmptyState title="Chưa có tài khoản WhatsApp" hint="Bấm “Thêm tài khoản WhatsApp” rồi quét mã trên điện thoại." />
            </If>
            <If when={tab() === "email"}>
              <EmptyState title="Chưa có tài khoản SMTP" hint="Thêm tài khoản SMTP trước khi chạy chiến dịch email." />
            </If>
            <If when={tab() === "facebook"}>
              <EmptyState title="Chưa có trang Facebook" hint="Bấm “Thêm trang” và dán Page ID cùng access token." />
            </If>
          </If>

          {/* Zalo accounts */}
          <If when={showZalo() && (zaloRows().length > 0 || extraManagedForChannel("zalo").length > 0)}>
            <View testID="settings-zalo-list" class="gap-2">
              <Each of={zaloRows()} key={(a) => a.accountKey}>
                {(a) => {
                  const managed = () => zaloManagedOf(a());
                  const isPaused = () => (managed().pausedAt !== null && managed().pausedAt !== "") || managed().status === "paused";
                  const showRuntime = () => shouldShowRuntimeBadge(a().authStatus);
                  const statusOverride = () => {
                    if (isPaused()) return { label: "Tạm dừng", tone: "neutral" as BadgeTone, needsRelogin: false };
                    if (!showRuntime()) {
                      return { label: "", tone: authTone(a().authStatus), needsRelogin: true };
                    }
                    return {
                      label: runtimeLabel(a().runtimeStatus),
                      tone: authTone(a().runtimeStatus),
                      needsRelogin: a().runtimeStatus !== "connected" && a().runtimeStatus !== "connecting",
                    };
                  };
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-zalo-${a().accountKey}`}
                      errorTestID={`settings-zalo-error-${a().accountKey}`}
                      verifyTestID={`settings-zalo-verify-${a().accountKey}`}
                      reconnectTestID={`settings-zalo-reconnect-${a().accountKey}`}
                      deleteTestID={`settings-zalo-del-${a().accountKey}`}
                      subtitle={() => a().accountKey}
                      avatarUrl={() => a().avatar}
                      extraBadge={() => (isPaused() ? null : { label: authLabel(a().authStatus), tone: authTone(a().authStatus) })}
                      statusOverride={statusOverride}
                      errorText={() => localizeChannelError(a().authError ?? a().lastError)}
                      supportsDaemonMeta={managed().id > 0}
                      busy={() => busy() || zaloReconnecting() !== null}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => { void verifyZalo(a(), managed().id); }}
                      onReconnect={() => { void reconnectZalo(a()); }}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                      onRemove={() => removingZalo.set(a())}
                    />
                  );
                }}
              </Each>
              <Each of={extraManagedForChannel("zalo")} key={(a) => String(a.id)}>
                {(a) => (
                  <AccountCard
                    account={a}
                    busy={busy}
                    onTogglePause={() => { void handleTogglePause(a()); }}
                    onVerify={() => { void handleCheckHealth(a()); }}
                    onReconnect={() => { void startZaloLogin(); }}
                    onEditMeta={() => editingMeta.set(a())}
                    onSetDefault={() => { void handleSetDefault(a()); }}
                    onEditSafety={() => editingSafety.set(a())}
                    onRemove={() =>
                      removingZalo.set({
                        accountKey: a().providerAccountKey,
                        displayName: a().displayName,
                        avatar: null,
                        authStatus: "valid",
                        authCheckedAt: null,
                        authError: null,
                        runtimeStatus: a().workerRunning ? "connected" : "disconnected",
                        lastConnectedAt: null,
                        lastError: null,
                      })
                    }
                  />
                )}
              </Each>
            </View>
          </If>

          {/* WhatsApp re-auth accounts */}
          <If when={showWa() && waReauthRows().length > 0}>
            <View testID="settings-wa-reauth-list" class="gap-2">
              <Each of={waReauthRows()} key={(a) => String(a.id)}>
                {(a) => {
                  const managed = () => waManagedOf(a(), true);
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-wa-reauth-${a().id}`}
                      reconnectTestID={`settings-wa-reauth-qr-${a().id}`}
                      deleteTestID={`settings-wa-reauth-del-${a().id}`}
                      subtitle={() => "Quét lại mã QR 1 lần để tiếp tục gửi/nhận — toàn bộ tin nhắn & khách hàng được giữ nguyên."}
                      statusOverride={() => {
                        const paused = (managed().pausedAt !== null && managed().pausedAt !== "") || managed().status === "paused";
                        return paused
                          ? { label: "Tạm dừng", tone: "neutral", needsRelogin: false }
                          : { label: "Cần quét lại QR", tone: "warning", needsRelogin: true };
                      }}
                      busy={busy}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => { void handleCheckHealth(managed()); }}
                      onReconnect={() => { void startWaLogin(); }}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                      onRemove={() => removingWa.set(a())}
                    />
                  );
                }}
              </Each>
            </View>
          </If>

          {/* WhatsApp connected accounts */}
          <If when={showWa() && (waConnected().length > 0 || extraManagedForChannel("whatsapp").length > 0)}>
            <View class="gap-2">
              <Each of={waConnected()} key={(a) => String(a.id)}>
                {(a) => {
                  const managed = () => waManagedOf(a(), false);
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-wa-${a().id}`}
                      deleteTestID={`settings-wa-del-${a().id}`}
                      subtitle={() => a().phone_number ?? a().provider_account_key}
                      busy={busy}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => { void handleCheckHealth(managed()); }}
                      onReconnect={() => { void startWaLogin(); }}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                      onRemove={() => removingWa.set(a())}
                    />
                  );
                }}
              </Each>
              <Each of={extraManagedForChannel("whatsapp")} key={(a) => String(a.id)}>
                {(a) => (
                  <AccountCard
                    account={a}
                    busy={busy}
                    onTogglePause={() => { void handleTogglePause(a()); }}
                    onVerify={() => { void handleCheckHealth(a()); }}
                    onReconnect={() => { void startWaLogin(); }}
                    onEditMeta={() => editingMeta.set(a())}
                    onSetDefault={() => { void handleSetDefault(a()); }}
                    onEditSafety={() => editingSafety.set(a())}
                    onRemove={() =>
                      removingWa.set({
                        id: a().id,
                        provider_account_key: a().providerAccountKey,
                        display_name: a().displayName,
                        phone_number: null,
                      })
                    }
                  />
                )}
              </Each>
            </View>
          </If>

          {/* Telegram accounts inside `Tất cả` tab */}
          <If when={showTgInAll() && (tgDirectRows().length > 0 || extraManagedForChannel("telegram").length > 0)}>
            <View class="gap-2">
              <Each of={tgDirectRows()} key={(a) => String(a.id)}>
                {(a) => {
                  const managed = () => tgManagedOf(a());
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-tg-account-${a().id}`}
                      reconnectTestID={`settings-tg-relogin-${a().id}`}
                      busy={busy}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => { void handleCheckHealth(managed()); }}
                      onReconnect={openTelegramAdd}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                    />
                  );
                }}
              </Each>
              <Each of={extraManagedForChannel("telegram")} key={(a) => String(a.id)}>
                {(a) => (
                  <AccountCard
                    account={a}
                    busy={busy}
                    onTogglePause={() => { void handleTogglePause(a()); }}
                    onVerify={() => { void handleCheckHealth(a()); }}
                    onReconnect={openTelegramAdd}
                    onEditMeta={() => editingMeta.set(a())}
                    onSetDefault={() => { void handleSetDefault(a()); }}
                    onEditSafety={() => editingSafety.set(a())}
                  />
                )}
              </Each>
            </View>
          </If>

          {/* Email / SMTP accounts */}
          <If when={showEmail() && (smtpRows().length > 0 || extraManagedForChannel("email").length > 0)}>
            <View class="gap-2">
              <Each of={smtpRows()} key={(a) => String(a.id)}>
                {(a) => {
                  const managed = () => smtpManagedOf(a());
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-smtp-${a().id}`}
                      editTestID={`settings-smtp-edit-${a().id}`}
                      deleteTestID={`settings-smtp-del-${a().id}`}
                      subtitle={() => `${a().host}:${a().port} · ${a().from_email}`}
                      extraBadge={() => ({ label: a().security, tone: "neutral" })}
                      supportsDaemonMeta={managed().id > 0}
                      busy={busy}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => {
                        if (managed().id > 0) void handleCheckHealth(managed());
                        else openSmtpForm(a());
                      }}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                      onEditChannelConfig={() => openSmtpForm(a())}
                      onRemove={() => removingSmtp.set(a())}
                    />
                  );
                }}
              </Each>
              <Each of={extraManagedForChannel("email")} key={(a) => String(a.id)}>
                {(a) => (
                  <AccountCard
                    account={a}
                    busy={busy}
                    onTogglePause={() => { void handleTogglePause(a()); }}
                    onVerify={() => { void handleCheckHealth(a()); }}
                    onEditMeta={() => editingMeta.set(a())}
                    onSetDefault={() => { void handleSetDefault(a()); }}
                    onEditSafety={() => editingSafety.set(a())}
                  />
                )}
              </Each>
            </View>
          </If>

          {/* Facebook Pages */}
          <If when={showFb() && (fbRows().length > 0 || extraManagedForChannel("messenger").length > 0)}>
            <View class="gap-2">
              <Each of={fbRows()} key={(a) => a.pageId}>
                {(a) => {
                  const managed = () => fbManagedOf(a());
                  const showRuntime = () => shouldShowRuntimeBadge(a().tokenStatus);
                  return (
                    <AccountCard
                      account={managed}
                      cardTestID={`settings-fb-${a().pageId}`}
                      errorTestID={`settings-fb-error-${a().pageId}`}
                      deleteTestID={`settings-fb-del-${a().pageId}`}
                      subtitle={() => `ID: ${a().pageId}`}
                      avatarUrl={() => a().avatarUrl}
                      extraBadge={() => ({ label: tokenLabel(a().tokenStatus), tone: authTone(a().tokenStatus) })}
                      statusOverride={() => {
                        const paused = (managed().pausedAt !== null && managed().pausedAt !== "") || managed().status === "paused";
                        if (paused) return { label: "Tạm dừng", tone: "neutral", needsRelogin: false };
                        if (!showRuntime()) return { label: "", tone: authTone(a().tokenStatus), needsRelogin: true };
                        return {
                          label: runtimeLabel(a().runtimeStatus),
                          tone: authTone(a().runtimeStatus),
                          needsRelogin: false,
                        };
                      }}
                      errorText={() => localizeChannelError(a().lastError)}
                      supportsDaemonMeta={managed().id > 0}
                      busy={busy}
                      onTogglePause={() => { void handleTogglePause(managed()); }}
                      onVerify={() => { void handleCheckHealth(managed()); }}
                      onReconnect={openFbForm}
                      onEditMeta={() => editingMeta.set(managed())}
                      onSetDefault={() => { void handleSetDefault(managed()); }}
                      onEditSafety={() => editingSafety.set(managed())}
                      onRemove={() => removingFb.set(a())}
                    />
                  );
                }}
              </Each>
              <Each of={extraManagedForChannel("messenger")} key={(a) => String(a.id)}>
                {(a) => (
                  <AccountCard
                    account={a}
                    busy={busy}
                    onTogglePause={() => { void handleTogglePause(a()); }}
                    onVerify={() => { void handleCheckHealth(a()); }}
                    onReconnect={openFbForm}
                    onEditMeta={() => editingMeta.set(a())}
                    onSetDefault={() => { void handleSetDefault(a()); }}
                    onEditSafety={() => editingSafety.set(a())}
                  />
                )}
              </Each>
            </View>
          </If>
        </View>
      </If>

      {/* ---- Shared Wave 2 Modals: Rename/Color & Safety/Proxy ---- */}
      <AccountNicknameColorModal
        account={editingMeta}
        onClose={() => editingMeta.set(null)}
        onSaved={() => { void loadAll(); }}
      />
      <AccountSafetyModal
        account={editingSafety}
        onClose={() => editingSafety.set(null)}
        onSaved={() => { void loadAll(); }}
      />

      {/* ---- Zalo Modals ---- */}
      <Modal open={removingZalo() !== null} title="Đăng xuất & Gỡ tài khoản Zalo?" onClose={() => removingZalo.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            {`Phiên “${removingZalo()?.displayName ?? removingZalo()?.accountKey ?? ""}” sẽ được gỡ khỏi máy này (lịch sử hội thoại và khách hàng vẫn được giữ nguyên — 100% dữ liệu không bị xoá).`}
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removingZalo.set(null)} />
            <Button testID="settings-zalo-confirm-del" variant="destructive" label="Đăng xuất & Gỡ" onPress={() => { void confirmRemoveZalo(); }} />
          </View>
        </View>
      </Modal>

      <Modal open={zaloQrOpen()} title="Thêm tài khoản Zalo" onClose={closeZaloQr}>
        <View testID="settings-zalo-qr" class="items-center gap-3">
          <If when={zaloQrError() !== null}>
            <Text testID="settings-zalo-qr-error" class="text-[13px] text-danger">{zaloQrError() ?? ""}</Text>
          </If>
          <If when={zaloQrImage() !== null}>
            <Image testID="settings-zalo-qr-image" src={zaloQrImage() ?? ""} class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4" />
          </If>
          <Text class="text-[13px] text-ink-secondary">{zaloQrStatus()}</Text>
          <View class="flex-row justify-end gap-2">
            <If when={zaloQrError() !== null && !zaloStarting()}>
              <Button testID="settings-zalo-qr-retry" variant="primary" label="Tạo mã mới" onPress={() => { void startZaloLogin(); }} />
            </If>
            <Button testID="settings-zalo-qr-close" label="Đóng" onPress={closeZaloQr} />
          </View>
        </View>
      </Modal>

      {/* ---- WhatsApp Modals ---- */}
      <Modal open={waQrOpen()} title="Kết nối WhatsApp" onClose={closeWaQr}>
        <View testID="settings-wa-qr" class="items-center gap-3">
          <If when={waQrError() !== null}>
            <Text testID="settings-wa-qr-error" class="text-[13px] text-danger">{waQrError() ?? ""}</Text>
          </If>
          <If when={waQrImage() !== null}>
            <Image testID="settings-wa-qr-image" src={waQrImage() ?? ""} class="h-56 w-56 rounded-[8px] border border-edge bg-qr-plate p-4" />
          </If>
          <If when={waQrImage() === null && waQrRaw() !== null}>
            <View class="w-[360px] gap-1 rounded-[8px] border border-edge bg-app p-3">
              <Text class="text-xs font-medium text-ink">Nội dung mã QR</Text>
              <Text testID="settings-wa-qr-raw" class="font-mono text-xs text-ink-secondary">{waQrRaw() ?? ""}</Text>
            </View>
          </If>
          <If when={waQrRaw() !== null}>
            <Text class="text-xs text-ink-secondary">{`Mã #${waQrSequence()} · còn ${waQrSeconds()} giây`}</Text>
          </If>
          <Text class="text-[13px] text-ink-secondary">{waQrStatus()}</Text>
          <View class="flex-row justify-end">
            <Button label="Đóng" onPress={closeWaQr} />
          </View>
        </View>
      </Modal>

      <Modal open={removingWa() !== null} title="Đăng xuất & Gỡ tài khoản WhatsApp?" onClose={() => removingWa.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            {`“${removingWa()?.display_name ?? removingWa()?.phone_number ?? removingWa()?.provider_account_key ?? ""}” sẽ ngừng nhận và gửi tin. 100% lịch sử hội thoại & khách hàng được giữ nguyên.`}
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removingWa.set(null)} />
            <Button testID="settings-wa-confirm-del" variant="destructive" label="Đăng xuất & Gỡ" onPress={() => { void confirmRemoveWa(); }} />
          </View>
        </View>
      </Modal>

      {/* ---- SMTP Modals ---- */}
      <Modal
        open={smtpFormOpen()}
        title={smtpEditingId() === null ? "Thêm tài khoản email" : "Sửa tài khoản email"}
        onClose={() => smtpFormOpen.set(false)}
        class="m-auto max-h-full w-[560px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
      >
        <View class="gap-3">
          <Input testID="settings-smtp-name" value={smtpName()} placeholder="Tên tài khoản (vd: SMTP chính)" onValue={(v) => smtpName.set(v)} />
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-host" value={smtpHost()} placeholder="smtp.example.com" onValue={(v) => smtpHost.set(v)} /></View>
            <View class="w-[120px]"><Input testID="settings-smtp-port" value={smtpPort()} placeholder="587" onValue={(v) => smtpPort.set(v)} /></View>
          </View>
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-username" value={smtpUser()} placeholder="Username" onValue={(v) => smtpUser.set(v)} /></View>
            <View class="flex-1">
              <Input testID="settings-smtp-password" masked value={smtpPass()} placeholder={smtpEditingId() === null ? "Mật khẩu" : "Để trống giữ mật khẩu cũ"} onValue={(v) => smtpPass.set(v)} />
            </View>
          </View>
          <View class="flex-row gap-2">
            <View class="flex-1"><Input testID="settings-smtp-from-name" value={smtpFromName()} placeholder="Tên người gửi" onValue={(v) => smtpFromName.set(v)} /></View>
            <View class="flex-1"><Input testID="settings-smtp-from-email" value={smtpFromEmail()} placeholder="Email người gửi" onValue={(v) => smtpFromEmail.set(v)} /></View>
          </View>
          <View class="flex-row gap-2">
            <Each of={SECURITY} key={(s) => s}>
              {(s) => (
                <Chip testID={`settings-smtp-sec-${s()}`} label={s() === "NONE" ? "Không mã hoá" : s()} selected={smtpSec() === s()} onPress={() => smtpSec.set(s())} />
              )}
            </Each>
          </View>
          <If when={smtpFormError() !== null}>
            <Text testID="settings-smtp-error" class="text-[13px] text-danger">{smtpFormError() ?? ""}</Text>
          </If>
          <If when={smtpTestResult() !== null}>
            <Text testID="settings-smtp-test-result" class="text-[13px] text-ink-secondary">{smtpTestResult() ?? ""}</Text>
          </If>
          <View class="flex-row items-center justify-between gap-2">
            <Button testID="settings-smtp-test" size="sm" label="Kiểm tra kết nối" disabled={smtpTesting()} onPress={() => { void testSmtp(); }} />
            <View class="flex-row gap-2">
              <Button label="Huỷ" onPress={() => smtpFormOpen.set(false)} />
              <Button testID="settings-smtp-save" variant="primary" label="Lưu" disabled={smtpSaving()} onPress={() => { void submitSmtp(); }} />
            </View>
          </View>
        </View>
      </Modal>

      <Modal open={removingSmtp() !== null} title="Gỡ tài khoản email?" onClose={() => removingSmtp.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            {`“${removingSmtp()?.name ?? ""}” sẽ bị gỡ khỏi danh sách gửi. 100% lịch sử hội thoại & khách hàng được giữ nguyên.`}
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removingSmtp.set(null)} />
            <Button testID="settings-smtp-confirm-del" variant="destructive" label="Gỡ" onPress={() => { void confirmRemoveSmtp(); }} />
          </View>
        </View>
      </Modal>

      {/* ---- Facebook Modals ---- */}
      <Modal
        open={fbFormOpen()}
        title="Thêm trang Facebook"
        onClose={() => fbFormOpen.set(false)}
        class="m-auto h-[640px] max-h-full w-[620px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"
      >
        <Scroll class="min-h-0 flex-1">
          <View class="gap-3">
            <View class="gap-2 rounded-[8px] bg-inset p-3">
              <Text class="text-[13px] font-medium text-ink">Tìm trang từ token</Text>
              <Text class="text-xs text-ink-secondary">
                Dán access token của người dùng hoặc URL chuyển hướng sau khi đăng nhập Meta.
              </Text>
              <Input testID="settings-fb-discover-token" masked value={fbDiscoverToken()} placeholder="Access token hoặc URL chuyển hướng" onValue={(v) => fbDiscoverToken.set(v)} />
              <View class="flex-row justify-end">
                <Button testID="settings-fb-discover" size="sm" label="Tìm trang" disabled={fbDiscovering()} onPress={() => { void discoverFb(); }} />
              </View>
              <If when={fbDiscovered().length > 0}>
                <View class="gap-1">
                  <Each of={fbDiscovered()} key={(p) => p.id}>
                    {(p) => (
                      <Checkbox testID={`settings-fb-page-${p().id}`} checked={fbSelectedPages().has(p().id)} label={`${p().name} · ${p().id}`} onChange={() => toggleFbPage(p().id)} />
                    )}
                  </Each>
                </View>
                <View class="flex-row justify-end">
                  <Button testID="settings-fb-save-pages" size="sm" label="Lưu trang đã chọn" disabled={fbSavingPages()} onPress={() => { void saveDiscoveredFb(); }} />
                </View>
              </If>
            </View>
            <Text class="text-xs text-ink-secondary">Hoặc thêm thủ công:</Text>
            <Input testID="settings-fb-page" value={fbPageId()} placeholder="Page ID" onValue={(v) => fbPageId.set(v)} />
            <Input testID="settings-fb-name" value={fbPageName()} placeholder="Tên trang (không bắt buộc)" onValue={(v) => fbPageName.set(v)} />
            <Input testID="settings-fb-token" masked value={fbToken()} placeholder="Access token" onValue={(v) => fbToken.set(v)} />
            <Text class="text-xs text-ink-secondary">Cần mạng để Meta kiểm tra token trước khi lưu.</Text>
            <If when={fbFormError() !== null}>
              <Text testID="settings-fb-error" class="text-[13px] text-danger">{fbFormError() ?? ""}</Text>
            </If>
            <View class="flex-row justify-end gap-2">
              <Button label="Huỷ" onPress={() => fbFormOpen.set(false)} />
              <Button testID="settings-fb-save" variant="primary" label="Lưu" disabled={fbSaving()} onPress={() => { void submitFb(); }} />
            </View>
          </View>
        </Scroll>
      </Modal>

      <Modal open={removingFb() !== null} title="Đăng xuất & Gỡ trang Facebook?" onClose={() => removingFb.set(null)}>
        <View class="gap-3">
          <Text class="text-[13px] text-ink-secondary">
            {`“${removingFb()?.pageName ?? removingFb()?.pageId ?? ""}” sẽ bị ngắt khỏi RSale. 100% lịch sử hội thoại & khách hàng được giữ nguyên.`}
          </Text>
          <View class="flex-row justify-end gap-2">
            <Button label="Giữ lại" autoFocus onPress={() => removingFb.set(null)} />
            <Button testID="settings-fb-confirm-del" variant="destructive" label="Đăng xuất & Gỡ" onPress={() => { void confirmRemoveFb(); }} />
          </View>
        </View>
      </Modal>
    </View>
  );
}
