// A test-only entry for the Google-only Account modal (RS #738): the real `LicenseModal` and the real `license.ts`
// facade, wired to a scripted fake of the 5 `rsale-license-worker` ops (`license.status`, `license.refresh`,
// `license.signInWithGoogle`, `license.cancelGoogleSignIn`, `license.signOut`) and 2 events (`license-changed`,
// `license-google-auth`). The log line `ops` lists the ops the screens sent in order.
import { mount, signal, Storage, Text, View } from "nsh";
import { LicenseModal } from "../components/LicenseModal";
import { emitCoreEvent } from "../stores/coreEvents";
import { useEngineCaller } from "../stores/engineOps";
import { openLicenseModal, runStartupLicenseGate } from "../stores/license";
import { Button } from "../ui";

const GOOGLE_AUTH_URL = "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=pkce-demo";
const GOOGLE_REDIRECT_TO = "http://127.0.0.1:43123/callback";

const log = signal<string[]>([]);
let configured = true;
let signedIn = false;
let offlineGrace = false;
let userEmail = "google-demo@rsale.test";
let scenarioLoaded = false;
let connectionError = false;
let remainingErrorRefreshes = 0;
let googleMode = "pending";
let googlePending = false;
let googleTimer: ReturnType<typeof setTimeout> | null = null;

function clearGoogleTimer() {
  if (googleTimer !== null) {
    clearTimeout(googleTimer);
    googleTimer = null;
  }
}

async function ensureScenario() {
  if (scenarioLoaded) return;
  scenarioLoaded = true;
  const rawErr = await Storage.getItem("license_harness_error_refreshes");
  const parsed = rawErr ? Number.parseInt(rawErr, 10) : 0;
  if (Number.isFinite(parsed) && parsed > 0) {
    connectionError = true;
    remainingErrorRefreshes = parsed;
  }
  const mode = await Storage.getItem("license_harness_google_mode");
  if (mode !== null && mode.trim() !== "") {
    googleMode = mode.trim();
  }
  const initialState = await Storage.getItem("license_harness_initial_state");
  if (initialState === "unconfigured") {
    configured = false;
    signedIn = false;
  } else if (initialState === "signed_in") {
    configured = true;
    signedIn = true;
  } else if (initialState === "offline_grace") {
    configured = true;
    signedIn = true;
    offlineGrace = true;
  }
}

const snapshot = () => ({
  configured,
  authenticated: signedIn,
  verified: signedIn,
  user: signedIn ? { id: "user-1", email: userEmail } : null,
  verification: !configured
    ? { allowed: false, reason: "unconfigured" }
    : connectionError
      ? { allowed: false, reason: "error" }
      : signedIn
        ? { allowed: true, reason: offlineGrace ? "offline_grace" : "authenticated" }
        : { allowed: false, reason: "unauthenticated" },
});

useEngineCaller(async (op) => {
  await ensureScenario();
  log.set([...log(), op]);
  switch (op) {
    case "license.status":
      return snapshot();
    case "license.refresh":
      if (connectionError) {
        if (remainingErrorRefreshes > 0) {
          remainingErrorRefreshes -= 1;
        } else {
          connectionError = false;
          signedIn = true;
        }
      }
      return snapshot();
    case "license.signInWithGoogle": {
      clearGoogleTimer();
      if (googleMode === "unconfigured_error") {
        throw Object.assign(new Error("LICENSE_UNCONFIGURED"), { code: -230 });
      }
      googlePending = true;
      const authUrl = googleMode === "unsafe_url" ? "javascript:alert(1)" : GOOGLE_AUTH_URL;
      if (googleMode === "complete") {
        googleTimer = setTimeout(() => {
          googleTimer = null;
          if (!googlePending) return;
          googlePending = false;
          signedIn = true;
          offlineGrace = false;
          userEmail = "google-demo@rsale.test";
          emitCoreEvent("license-changed", {
            configured: true,
            authenticated: true,
            verified: true,
            reason: "authenticated",
            user: { id: "user-1", email: userEmail },
          });
          emitCoreEvent("license-google-auth", { status: "completed" });
        }, 40);
      } else if (googleMode === "error_denied") {
        googleTimer = setTimeout(() => {
          googleTimer = null;
          if (!googlePending) return;
          googlePending = false;
          emitCoreEvent("license-google-auth", { status: "error", code: "LICENSE_OAUTH_DENIED" });
        }, 40);
      } else if (googleMode === "timeout") {
        googleTimer = setTimeout(() => {
          googleTimer = null;
          if (!googlePending) return;
          googlePending = false;
          emitCoreEvent("license-google-auth", { status: "timeout", code: "LICENSE_OAUTH_TIMEOUT" });
        }, 40);
      }
      return {
        pending: true,
        auth_url: authUrl,
        redirect_to: GOOGLE_REDIRECT_TO,
        expires_in_ms: 180000,
      };
    }
    case "license.cancelGoogleSignIn": {
      clearGoogleTimer();
      const wasPending = googlePending;
      googlePending = false;
      if (wasPending) {
        emitCoreEvent("license-google-auth", { status: "canceled" });
      }
      return { canceled: wasPending };
    }
    case "license.signOut":
      clearGoogleTimer();
      googlePending = false;
      signedIn = false;
      offlineGrace = false;
      return snapshot();
    default:
      throw new Error(`unexpected op ${op}`);
  }
});
void runStartupLicenseGate();

function Harness() {
  return (
    <View class="flex-1 bg-app p-6">
      <Button testID="open-license" label="Tài khoản" onPress={openLicenseModal} />
      <Text testID="ops">{`ops: ${log().join(" ")}`}</Text>
      <LicenseModal />
    </View>
  );
}
mount(Harness);
