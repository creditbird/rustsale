/**
 * RS-V4 #230 cut-over: the license state the Shell and `LicenseModal` read, now backed by `rsale-wa-worker`.
 *
 * Every `license.*` op runs in the engine (`docs/v4/license-move-to-engine.md`): the session tokens, the Supabase
 * calls, the device registration and the payment polling stay there. This file keeps the names the screens already
 * import and forwards them to the reactive store of `licenseEngine.ts` (the adapter that mirrors the engine's NDJSON
 * contract), wired to `callEngine` and the engine's events.
 *
 * What is gone from the TSX bundle: `fetch`, `setInterval`, `Util.hardwareId`, `Util.supabaseConfig`, the stored
 * session (`rustsale_license_session` is scrubbed once at startup, decision Q4) and the build-time Supabase
 * settings. The only timer left is the 2 s "copied" flash on the two copy buttons.
 */
import { Clipboard, signal } from "nsh";
import { onEngineEvent } from "./engineOps";
import { callLicenseWorker } from "./rulSidecars";
import { createLicenseEngineStore, transferMemoFor } from "./licenseEngine";
import { notify } from "./toast";

export {
  DEFAULT_LICENSE_PLANS as DEFAULT_PLANS,
  formatLicenseDate,
  formatVnd,
  licenseInitials,
  transferMemoFor,
} from "./licenseEngine";
export type {
  DeviceVerificationResult,
  HardwareInfo,
  LicenseCancelGoogleSignInReply,
  LicenseGoogleAuthEvent,
  LicenseGoogleAuthStatus,
  LicenseGoogleSignInReply,
  LicenseTab,
  LicenseUser,
  PaymentTransaction,
  SubscriptionPlan,
  UserDevice,
  VerificationReason,
} from "./licenseEngine";

/** The store of this process. Creating it only makes signals; the pure-Rul license worker starts on the first op. */
const store = createLicenseEngineStore({ call: (op, args) => callLicenseWorker(op, args), subscribe: onEngineEvent });

// Reactive license state shared between Shell (sidebar + startup gate) and LicenseModal.
export const licenseModalOpen = store.modalOpen;
export const licensePreventClose = store.preventClose;
export const licenseVerified = store.verified;
export const licenseConfigured = store.configured;
export const licenseLoading = store.loading;
export const licenseError = store.error;
export const licenseSuccess = store.success;
export const licenseTab = store.tab;
export const licenseUser = store.user;
export const licenseHwInfo = store.hwInfo;
export const licenseVerification = store.verification;
export const licenseDevices = store.devices;
export const licensePlans = store.plans;
export const licenseSelectedPlan = store.selectedPlan;
export const licenseTransaction = store.transaction;
export const licensePolling = store.polling;
export const licenseGoogleAuthPending = store.googleAuthPending;
export const licenseGoogleAuthUrl = store.googleAuthUrl;
export const licenseCopiedHwid = signal(false);
export const licenseCopiedMemo = signal(false);
export const licenseCopiedGoogleUrl = signal(false);

let copiedHwidTimer: ReturnType<typeof setTimeout> | null = null;
let copiedMemoTimer: ReturnType<typeof setTimeout> | null = null;
let copiedGoogleUrlTimer: ReturnType<typeof setTimeout> | null = null;

/** Loads the cached status (`license.status`, read-only); the hardware ID arrives with it. */
export async function loadHardwareInfo() {
  await store.loadStatus();
  return licenseHwInfo();
}

/** Loads the subscription plans (`license.plans`); the engine answers the offline defaults when it cannot reach Supabase. */
export function loadSubscriptionPlans() {
  return store.loadPlans();
}

/** Explicit server check and token rotation (`license.refresh`). */
export function refreshLicenseVerification() {
  return store.refreshVerification();
}

/**
 * Startup license gate (UI-46 / BG-14): runs when the engine reports a configured license server. An unconfigured
 * dev/test build leaves the gate off.
 */
export function runStartupLicenseGate(): Promise<void> {
  return store.runStartupGate();
}

/** Opens the License modal and loads plans and verification state. */
export function openLicenseModal(): void {
  store.openModal();
}

/** Closes the License modal unless the startup gate requires activation. */
export function closeLicenseModal(): void {
  store.closeModal();
}

/** Signs in (`license.signIn`): the password goes to the engine and is not kept. */
export function signInLicense(email: string, password: string): Promise<void> {
  return store.signIn(email, password);
}

/** Starts loopback Google OAuth PKCE sign-in (`license.signInWithGoogle`). */
export function signInLicenseWithGoogle(): Promise<void> {
  return store.signInWithGoogle();
}

/** Cancels a pending loopback Google OAuth sign-in (`license.cancelGoogleSignIn`). */
export function cancelGoogleLicenseSignIn(): Promise<void> {
  return store.cancelGoogleSignIn();
}

/** Registers an account (`license.register`). Returns true when the engine accepted it. */
export function registerLicense(email: string, password: string): Promise<boolean> {
  return store.register(email, password);
}

/** Signs out (`license.signOut`) and re-enables the gate when a server is configured. */
export function logoutLicense(): Promise<void> {
  return store.signOut();
}

/** Revokes a registered device (`license.revokeDevice`). */
export function revokeLicenseDevice(deviceId: string): Promise<void> {
  return store.revokeDevice(deviceId);
}

/** Selects a subscription plan; an open order of another plan is cancelled. */
export function selectLicensePlan(planId: string): void {
  store.selectPlan(planId);
}

/** Stops the payment polling the engine runs, keeping the order. */
export function stopPaymentPolling(): Promise<void> {
  return store.stopPaymentPolling(false);
}

/** Cancels the pending order and stops the engine's polling. */
export function resetLicensePayment(): void {
  void store.resetPayment();
}

/** Creates the VietQR order for the selected plan (`license.createPayment`); the engine polls its status. */
export function createLicensePayment(): Promise<void> {
  return store.createPayment();
}

/** Writes `text` to the clipboard and flashes the matching "copied" signal for 2 s. */
async function copyText(
  text: string,
  flag: typeof licenseCopiedHwid,
  timer: "hwid" | "memo" | "googleUrl",
  done: string,
  failed: string,
): Promise<void> {
  try {
    await Clipboard.writeText(text);
    flag.set(true);
    notify(done, "success");
    const current =
      timer === "hwid" ? copiedHwidTimer : timer === "memo" ? copiedMemoTimer : copiedGoogleUrlTimer;
    if (current !== null) clearTimeout(current);
    const next = setTimeout(() => {
      flag.set(false);
      if (timer === "hwid") copiedHwidTimer = null;
      else if (timer === "memo") copiedMemoTimer = null;
      else copiedGoogleUrlTimer = null;
    }, 2000);
    if (timer === "hwid") copiedHwidTimer = next;
    else if (timer === "memo") copiedMemoTimer = next;
    else copiedGoogleUrlTimer = next;
  } catch {
    notify(failed, "danger");
  }
}

/** Copies the device hardware ID (from the engine's snapshot) to the system clipboard. */
export async function copyLicenseHwid(): Promise<void> {
  const hwid = licenseHwInfo()?.hardware_id;
  if (!hwid) return;
  await copyText(hwid, licenseCopiedHwid, "hwid", "Đã sao chép HWID", "Không sao chép được HWID");
}

/** Copies the VietQR transfer memo to the system clipboard. */
export async function copyPaymentMemo(orderCode: number): Promise<void> {
  await copyText(
    transferMemoFor(orderCode),
    licenseCopiedMemo,
    "memo",
    "Đã sao chép nội dung chuyển khoản",
    "Không sao chép được nội dung chuyển khoản",
  );
}

/** Copies the sanitized Google OAuth authorize URL to the system clipboard for manual browser launch. */
export async function copyGoogleAuthUrl(): Promise<void> {
  const url = licenseGoogleAuthUrl();
  if (!url) return;
  await copyText(
    url,
    licenseCopiedGoogleUrl,
    "googleUrl",
    "Đã sao chép liên kết đăng nhập Google",
    "Không sao chép được liên kết đăng nhập Google",
  );
}

/** Releases the engine subscription and the copy-flash timers when the shell unmounts. */
export function cleanupLicenseTimers(): void {
  store.dispose();
  if (copiedHwidTimer !== null) {
    clearTimeout(copiedHwidTimer);
    copiedHwidTimer = null;
  }
  if (copiedMemoTimer !== null) {
    clearTimeout(copiedMemoTimer);
    copiedMemoTimer = null;
  }
  if (copiedGoogleUrlTimer !== null) {
    clearTimeout(copiedGoogleUrlTimer);
    copiedGoogleUrlTimer = null;
  }
}
