/**
 * RS #738: Google-only account state that Shell and `LicenseModal` read, backed by `rsale-license-worker`.
 *
 * Every `license.*` op runs in the pure-Rul license worker: the session tokens and Google OAuth PKCE flow stay there.
 * This facade exports the reactive signals and actions wired to `callLicenseWorker` and `onEngineEvent`.
 */
import { Clipboard, signal } from "nsh";
import { onEngineEvent } from "./engineOps";
import { callLicenseWorker } from "./rulSidecars";
import { createLicenseEngineStore } from "./licenseEngine";
import { notify } from "./toast";

export { formatLicenseDate, licenseInitials } from "./licenseEngine";
export type {
  AccountVerificationResult,
  LicenseCancelGoogleSignInReply,
  LicenseGoogleAuthEvent,
  LicenseGoogleAuthStatus,
  LicenseGoogleSignInReply,
  LicensePrepareWorkspaceReply,
  LicenseSnapshot,
  LicenseUser,
  VerificationReason,
} from "./licenseEngine";

/** The store of this process. Creating it only makes signals; the pure-Rul license worker starts on the first op. */
const store = createLicenseEngineStore({ call: (op, args) => callLicenseWorker(op, args), subscribe: onEngineEvent });

// Reactive account state shared between Shell (sidebar + startup gate) and LicenseModal.
export const licenseModalOpen = store.modalOpen;
export const licensePreventClose = store.preventClose;
export const licenseVerified = store.verified;
export const licenseConfigured = store.configured;
export const licenseLoading = store.loading;
export const licenseError = store.error;
export const licenseSuccess = store.success;
export const licenseUser = store.user;
export const licenseVerification = store.verification;
export const licenseGoogleAuthPending = store.googleAuthPending;
export const licenseGoogleAuthUrl = store.googleAuthUrl;
export const licenseGateSettled = store.gateSettled;
export const licenseCopiedGoogleUrl = signal(false);

/** True while auth is configured and the user has not completed sign-in (`RS #740`). */
export function isAuthGateBlocked(): boolean {
  return licenseConfigured() && (!licenseVerified() || licenseUser() === null);
}

/** Prepares `<baseDataDir>/users/<userId>/` via `rsale-license-worker` (`license.prepareUserWorkspace`). */
export function prepareLicenseUserWorkspace(userId: string) {
  return store.client.prepareUserWorkspace(userId);
}

let copiedGoogleUrlTimer: ReturnType<typeof setTimeout> | null = null;

/** Loads the cached account status (`license.status`, read-only). */
export function loadLicenseStatus() {
  return store.loadStatus();
}

/** Explicit server check and token rotation (`license.refresh`). */
export function refreshLicenseVerification() {
  return store.refreshVerification();
}

/**
 * Startup account gate: runs when the worker reports a configured auth server.
 * An unconfigured local self-build leaves the gate off.
 */
export function runStartupLicenseGate(): Promise<void> {
  return store.runStartupGate();
}

/** Opens the Account modal and refreshes verification state. */
export function openLicenseModal(): void {
  store.openModal();
}

/** Closes the Account modal unless the startup gate requires sign-in. */
export function closeLicenseModal(): void {
  store.closeModal();
}

/** Starts loopback Google OAuth PKCE sign-in (`license.signInWithGoogle`). */
export function signInLicenseWithGoogle(): Promise<void> {
  return store.signInWithGoogle();
}

/** Cancels a pending loopback Google OAuth sign-in (`license.cancelGoogleSignIn`). */
export function cancelGoogleLicenseSignIn(): Promise<void> {
  return store.cancelGoogleSignIn();
}

/** Signs out (`license.signOut`) and re-enables the gate when a server is configured. */
export function logoutLicense(): Promise<void> {
  return store.signOut();
}

/** Copies the sanitized Google OAuth authorize URL to the system clipboard for manual browser launch. */
export async function copyGoogleAuthUrl(): Promise<void> {
  const url = licenseGoogleAuthUrl();
  if (!url) return;
  try {
    await Clipboard.writeText(url);
    licenseCopiedGoogleUrl.set(true);
    notify("Đã sao chép liên kết đăng nhập Google", "success");
    if (copiedGoogleUrlTimer !== null) clearTimeout(copiedGoogleUrlTimer);
    copiedGoogleUrlTimer = setTimeout(() => {
      licenseCopiedGoogleUrl.set(false);
      copiedGoogleUrlTimer = null;
    }, 2000);
  } catch {
    notify("Không sao chép được liên kết đăng nhập Google", "danger");
  }
}

/** Releases the engine subscription and copy-flash timer when the shell unmounts. */
export function cleanupLicenseTimers(): void {
  store.dispose();
  if (copiedGoogleUrlTimer !== null) {
    clearTimeout(copiedGoogleUrlTimer);
    copiedGoogleUrlTimer = null;
  }
}
