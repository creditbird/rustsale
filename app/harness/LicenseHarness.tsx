// A test-only entry for the license modal (RS-V4 #230): the real `LicenseModal` and the real `license.ts` facade, wired
// to a scripted fake of the `rsale-wa-worker` license ops. No native module, no network: the same wire shapes as
// `docs/v4/license-move-to-engine.md`. The log line `ops` lists the ops the screens sent, in order, so a test can
// assert that nothing but engine ops ran (no `fetch`, no stored session).
import { mount, signal, Storage, Text, View } from "nsh";
import { LicenseModal } from "../components/LicenseModal";
import { emitCoreEvent } from "../stores/coreEvents";
import { useEngineCaller } from "../stores/engineOps";
import { openLicenseModal, runStartupLicenseGate } from "../stores/license";
import { Button } from "../ui";

const GOOGLE_AUTH_URL = "https://auth.rsale.test/auth/v1/authorize?provider=google&code_challenge=pkce-demo";
const GOOGLE_REDIRECT_TO = "http://127.0.0.1:43123/callback";

const HW = { hardware_id: "HWID-AAAA-BBBB-CCCC-DDDD", hostname: "workstation-01", os_info: "linux (x86_64)" };
const PLANS = [
  { id: "pro", name: "PRO Plan", price: 199000, duration_days: 30, max_devices: 3, description: "3 thiết bị", is_active: true, sort_order: 1 },
  { id: "enterprise", name: "ENTERPRISE Plan", price: 499000, duration_days: 30, max_devices: 10, description: "10 thiết bị", is_active: true, sort_order: 2 },
];
const device = (id: string, name: string, hardware: string) => ({
  id,
  user_id: "user-1",
  hardware_id: hardware,
  device_name: name,
  os_info: "linux",
  status: "active",
  last_active: "2026-12-13T08:00:00Z",
  created_at: "2026-12-01T08:00:00Z",
});

const log = signal<string[]>([]);
let signedIn = false;
let userEmail = "demo@rustsale.test";
let scenarioLoaded = false;
let connectionError = false;
let remainingErrorRefreshes = 0;
let googleMode = "pending";
let googlePending = false;
let googleTimer: ReturnType<typeof setTimeout> | null = null;
let devices = [device("dev-current", HW.hostname, HW.hardware_id), device("dev-old", "Laptop cũ", "HWID-OLD-DEVICE-9999")];
let tx: Record<string, unknown> | null = null;
let polling = false;

function clearGoogleTimer() {
  if (googleTimer !== null) {
    clearTimeout(googleTimer);
    googleTimer = null;
  }
}

async function ensureScenario() {
  if (scenarioLoaded) return;
  scenarioLoaded = true;
  const raw = await Storage.getItem("license_harness_error_refreshes");
  const parsed = raw ? Number.parseInt(raw, 10) : 0;
  if (Number.isFinite(parsed) && parsed > 0) {
    connectionError = true;
    remainingErrorRefreshes = parsed;
  }
  const mode = await Storage.getItem("license_harness_google_mode");
  if (mode !== null && mode.trim() !== "") {
    googleMode = mode.trim();
  }
}

const snapshot = () => ({
  configured: true,
  verified: signedIn,
  hardware: HW,
  user: signedIn ? { id: "user-1", email: userEmail } : null,
  verification: connectionError
    ? { allowed: false, reason: "error" }
    : signedIn
      ? { allowed: true, reason: "existing_device", plan_id: "pro", expires_at: "2027-01-15T00:00:00Z", max_devices: 3 }
      : { allowed: false, reason: "unauthenticated" },
  devices: signedIn ? devices : [],
  active_payment: tx,
  polling,
});

useEngineCaller(async (op, args) => {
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
    case "license.plans":
      return { plans: PLANS, fallback: false };
    case "license.signIn":
      clearGoogleTimer();
      googlePending = false;
      signedIn = args?.password === "secret123";
      userEmail = typeof args?.email === "string" && args.email.trim() !== "" ? args.email.trim() : "demo@rustsale.test";
      if (!signedIn) throw Object.assign(new Error("invalid login"), { code: -120 });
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
          userEmail = "google-demo@rsale.test";
          emitCoreEvent("license-changed", {
            configured: true,
            verified: true,
            reason: "existing_device",
            user: { id: "user-1", email: userEmail },
            plan_id: "pro",
            expires_at: "2027-01-15T00:00:00Z",
            max_devices: 3,
            current_devices: devices.length,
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
      return snapshot();
    case "license.register":
      return { ok: true };
    case "license.revokeDevice":
      devices = devices.filter((d) => d.id !== args?.device_id);
      return snapshot();
    case "license.createPayment":
      polling = true;
      tx = {
        id: "tx-1",
        order_code: 123456789,
        user_id: "user-1",
        amount: 199000,
        provider: "sepay",
        plan_id: String(args?.plan_id ?? "pro"),
        duration_days: 30,
        status: "pending",
        qr_code_url: "https://img.vietqr.io/image/ICB-101874355801-compact2.png",
        created_at: "2026-12-13T08:30:00Z",
      };
      return { transaction: tx, polling };
    case "license.paymentStatus":
      return { transaction: tx, polling };
    case "license.stopPaymentPolling":
      polling = false;
      if (args?.cancel_order === true) tx = null;
      return { stopped: true };
    default:
      throw new Error(`unexpected op ${op}`);
  }
});
void runStartupLicenseGate();

function Harness() {
  return (
    <View class="flex-1 bg-app p-6">
      <Button testID="open-license" label="Bản quyền" onPress={openLicenseModal} />
      <Text testID="ops">{`ops: ${log().join(" ")}`}</Text>
      <LicenseModal />
    </View>
  );
}
mount(Harness);
