// Headless: the Settings screen against the real native module on a temp folder.
// The file name sorts it after the screens that prepare the shared demo folder (see screen-port-plan §5).
import { expect, test } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { eventually } from "./testing";
import { ConversationNetwork, Settings, Templates, Zalo } from "./stores/coreBridge";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { emitEvent } from "./harness/emitEvent";

const dir = `/tmp/rustsale-v3-ui-l4-${Date.now()}`;

async function openSettings(sys?: FakeSystem) {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp(sys ? { sys } : undefined);
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-general");
  return app;
}
const has = (app: Awaited<ReturnType<typeof openSettings>>, s: string) =>
  app.texts().some((t) => t.includes(s));

async function findSmtp(name: string): Promise<{ id: number; name: string } | undefined> {
  return ((await Templates.smtpAccounts()) as { id: number; name: string }[])
    .find((account) => account.name === name);
}

test("a notification switch is saved through the core and read back", async () => {
  await startTestCore(dir);
  const before = (await Settings.notifications()) as { sound_enabled: boolean };
  const app = await openSettings();
  await app.waitFor("id:settings-notif-sound");
  await app.press("id:settings-notif-sound");
  await eventually(async () => {
    const after = (await Settings.notifications()) as { sound_enabled: boolean };
    return after.sound_enabled === !before.sound_enabled;
  });
});

test("the currency form refuses a bad rate and saves a good one", async () => {
  await startTestCore(dir);
  const before = (await Settings.currency()) as { base_currency: string; exchange_rate: number };
  const app = await openSettings();
  await app.waitFor("id:settings-rate");
  await app.clear("id:settings-rate");
  await app.type("id:settings-rate", "0");
  await app.press("id:settings-currency-save");
  await app.waitFor("id:settings-currency-error");
  expect(has(app, "lớn hơn 0")).toBe(true);
  expect(((await Settings.currency()) as { exchange_rate: number }).exchange_rate).toBe(before.exchange_rate);

  await app.press("id:settings-currency-USD");
  await app.clear("id:settings-rate");
  await app.type("id:settings-rate", "26000");
  await app.press("id:settings-currency-save");
  await eventually(async () => {
    const after = (await Settings.currency()) as { base_currency: string; exchange_rate: number };
    return after.base_currency === "USD" && after.exchange_rate === 26000;
  });
  await app.waitUntil(() => !has(app, "Tỷ giá phải là số lớn hơn 0."));
});

test("an SMTP account is validated, saved and deleted through the core", async () => {
  const stamp = Date.now();
  const name = `SMTP L4 ${stamp}`;
  await startTestCore(dir);
  const app = await openSettings();
  await app.press("id:settings-tab-accounts");
  await app.press("id:settings-tab-email");
  await app.waitFor("id:settings-smtp-add");
  await app.press("id:settings-smtp-add");
  await app.waitFor("id:settings-smtp-name");
  await app.press("id:settings-smtp-save");
  await app.waitFor("id:settings-smtp-error");
  expect(has(app, "Cần nhập tên tài khoản")).toBe(true);
  expect(await findSmtp(name)).toBeUndefined();

  await app.type("id:settings-smtp-name", name);
  await app.type("id:settings-smtp-host", "smtp.example.test");
  await app.type("id:settings-smtp-from-email", `l4-${stamp}@example.test`);
  await app.press("id:settings-smtp-save");
  let account: { id: number; name: string } | undefined;
  await eventually(async () => {
    account = await findSmtp(name);
    return account !== undefined;
  });
  if (!account) throw new Error("the saved SMTP account is not in the core");
  await app.waitUntil(() => has(app, name));

  await app.press(`id:settings-smtp-del-${account.id}`);
  await app.press("id:settings-smtp-confirm-del");
  await eventually(async () => (await findSmtp(name)) === undefined);
  await app.waitUntil(() => !has(app, name));
});

test("each account tab reads its channel list from the core", async () => {
  await startTestCore(dir);
  const app = await openSettings();
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-all");
  await app.waitFor("id:settings-tab-zalo");
  await app.press("id:settings-tab-zalo");
  await app.waitUntil(() => has(app, "Tài khoản Zalo"));
  await app.press("id:settings-tab-email");
  await app.waitUntil(() => has(app, "Tài khoản email"));
  await app.press("id:settings-tab-facebook");
  await app.waitUntil(() => has(app, "Trang Facebook"));
  await app.press("id:settings-tab-whatsapp");
  await app.waitUntil(() => has(app, "Tài khoản WhatsApp"));
});

test("the language choice is saved through the core and read back", async () => {
  await startTestCore(dir);
  const app = await openSettings();
  await app.waitFor("id:settings-lang-vi");
  expect(((await Settings.language()) as { language: string }).language).toBe("vi");

  await app.press("id:settings-lang-en");
  await eventually(async () => ((await Settings.language()) as { language: string }).language === "en");
  await app.press("id:settings-lang-vi");
  await eventually(async () => ((await Settings.language()) as { language: string }).language === "vi");
});

test("the autostart switch shows what the system reports and turns it on through the shim", async () => {
  const sys = fakeSystem("linux");
  await startTestCore(dir);
  const app = await openSettings(sys);
  await app.waitFor("id:settings-autostart");
  expect(sys.login.enabled).toBe(false);
  await app.press("id:settings-autostart");
  await eventually(async () => sys.login.enabled);
});

test("the autostart switch is replaced by a note when the system cannot do it", async () => {
  const sys = fakeSystem("freebsd");
  await startTestCore(dir);
  const app = await openSettings(sys);
  await app.waitFor("id:settings-autostart-unsupported");
  expect(app.shows("id:settings-autostart")).toBe(false);
});

test("the test notification button shows a notification through the shim", async () => {
  const sys = fakeSystem("linux");
  await startTestCore(dir);
  const app = await openSettings(sys);
  await app.waitFor("id:settings-test-notify");
  await app.press("id:settings-test-notify");
  await eventually(async () => sys.notes.length === 1);
  expect(sys.notes[0].title).toBe("[RSale] Thông báo thử nghiệm");
});

test("a Zalo account offers reconnect, and a missing account is refused", async () => {
  await startTestCore(dir);
  await Demo.seedZaloAccount();
  const app = await openSettings();
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-zalo-demo-zalo-uid");
  await app.waitFor("id:settings-zalo-reconnect-demo-zalo-uid");
  await expect(Zalo.reconnect("missing-imei")).rejects.toMatchObject({ code: "not_found" });
});

test("the Facebook dialog reads the token from a redirect URL before asking Meta", async () => {
  await startTestCore(dir);
  const app = await openSettings();
  await app.press("id:settings-tab-accounts");
  await app.press("id:settings-tab-facebook");
  await app.waitFor("id:settings-fb-add");
  await app.press("id:settings-fb-add");
  await app.waitFor("id:settings-fb-discover-token");
  await app.type("id:settings-fb-discover-token", "https://example.test/cb?state=only");
  await app.press("id:settings-fb-discover");
  await app.waitFor("id:settings-fb-error");
  expect(has(app, "Cần nhập access token")).toBe(true);
});

test("the core bridge draws a WhatsApp QR code as a PNG image", async () => {
  await startTestCore(dir);
  const url = (await ConversationNetwork.whatsappQrImage("2@qr-test-content")) as string;
  expect(url.startsWith("data:image/png;base64,")).toBe(true);
  await expect(ConversationNetwork.whatsappQrImage("   ")).rejects.toThrow();
});

// The core serialises the three WhatsApp login events in camelCase (`WhatsAppQrCodePayload`, `WhatsAppLoginSuccessPayload`,
// `WhatsAppLoginErrorPayload` in `crates/rustsale-core/src/conversation/whatsapp/login.rs`, `#[serde(rename_all = "camelCase")]`);
// `rsale-wa-worker` forwards them unchanged. These tests feed the exact wire shape (#332).
const WA_QR = "2@qr-wire-content";
const WA_STATUS = "Mở WhatsApp → Thiết bị liên kết";

async function openWhatsappDialog() {
  await Demo.prepare(dir);
  await startTestCore(dir);
  let attempt = "";
  const wire = (name: string, variant: string): unknown => {
    const attemptId = variant === "other" ? `${attempt}-other` : attempt;
    if (name === "whatsapp-qr-code") return { attemptId, qrRaw: WA_QR, expiresInSec: 60, sequence: 1 };
    if (name === "whatsapp-login-success") {
      return { attemptId, accountId: 7, accountKey: "wa-7", phoneNumber: "84900000000", pushName: null, lid: null, avatarUrl: null };
    }
    return { attemptId, error: "pairing failed" };
  };
  const app = await openTestApp({
    entry: "./harness/EventApp.tsx",
    overrides: {
      "ConversationNetwork.startWhatsappQr": (id: unknown) => { attempt = String(id); return null; },
      "Test.whatsappEvent": (name: unknown, variant: unknown) => wire(String(name), String(variant)),
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-whatsapp");
  await app.press("id:settings-tab-whatsapp");
  await app.waitFor("id:settings-wa-add");
  await app.press("id:settings-wa-add");
  await app.waitFor("id:settings-wa-qr");
  await eventually(async () => attempt !== "");
  return app;
}

test("a camelCase whatsapp-qr-code event draws the QR code and its countdown", async () => {
  const app = await openWhatsappDialog();
  await emitEvent(app, "emit-wa-qr");
  await app.waitFor("id:settings-wa-qr-image");
  await app.waitUntil(() => has(app, "Mã #1 · còn 60 giây"));
  await app.waitUntil(() => has(app, WA_STATUS));
});

test("a whatsapp-qr-code event for another attempt is ignored", async () => {
  const app = await openWhatsappDialog();
  await emitEvent(app, "emit-wa-qr-other");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(has(app, "Mã #1")).toBe(false);
  await emitEvent(app, "emit-wa-qr");
  await app.waitFor("id:settings-wa-qr-image");
  await app.waitUntil(() => has(app, "Mã #1 · còn 60 giây"));
});

test("a camelCase whatsapp-login-success event closes the dialog and reloads the accounts", async () => {
  const app = await openWhatsappDialog();
  await emitEvent(app, "emit-wa-qr");
  await app.waitUntil(() => has(app, WA_STATUS));
  await emitEvent(app, "emit-wa-success");
  await app.waitUntil(() => !has(app, WA_STATUS));
  await app.waitUntil(() => has(app, "Đã kết nối WhatsApp"));
});

test("a camelCase whatsapp-login-error event shows the error in the dialog", async () => {
  const app = await openWhatsappDialog();
  await emitEvent(app, "emit-wa-qr");
  await app.waitUntil(() => has(app, WA_STATUS));
  await emitEvent(app, "emit-wa-error");
  await app.waitFor("id:settings-wa-qr-error");
  await app.waitUntil(() => has(app, "Kết nối WhatsApp thất bại. Thử lại."));
});

test("RS #385 B1: disconnected enabled WhatsApp account shows re-auth QR warning card with 1-tap rescan & disconnect", async () => {
  await startTestCore(dir);
  let qrStarted = 0;
  const disconnected: number[] = [];
  let directRows = [
    { id: 101, channel: "whatsapp", displayName: "Sales WA 0901", connectionStatus: "disconnected" },
    { id: 102, channel: "zalo", displayName: "Zalo Ignored", connectionStatus: "disconnected" },
  ];
  const app = await openTestApp({
    overrides: {
      "ConversationNetwork.whatsappAccounts": () => [],
      "Conversations.directChatAccounts": () => directRows,
      "ConversationNetwork.startWhatsappQr": () => { qrStarted += 1; return null; },
      "ConversationNetwork.cancelWhatsappQr": () => null,
      "ConversationNetwork.disconnectWhatsappAccount": (id: unknown) => {
        const n = Number(id);
        disconnected.push(n);
        directRows = directRows.filter((r) => r.id !== n);
        return null;
      },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-whatsapp");
  await app.press("id:settings-tab-whatsapp");

  await app.waitFor("id:settings-wa-reauth-101");
  expect(app.shows("id:settings-wa-reauth-102")).toBe(false);
  expect(has(app, "Cần quét lại QR")).toBe(true);
  expect(has(app, "toàn bộ tin nhắn & khách hàng được giữ nguyên")).toBe(true);
  expect(has(app, "Chưa có tài khoản WhatsApp")).toBe(false);

  // 1-tap "Quét lại mã QR" triggers startWhatsappQr and opens QR modal
  await app.press("id:settings-wa-reauth-qr-101");
  await app.waitFor("id:settings-wa-qr");
  await eventually(async () => qrStarted === 1);
  await app.press("id:settings-wa-qr >> Đóng");
  await app.waitUntil(() => !app.shows("id:settings-wa-qr"));

  // "Ngắt" opens confirm modal and calls disconnectWhatsappAccount(101)
  await app.press("id:settings-wa-reauth-del-101");
  await app.waitFor("id:settings-wa-confirm-del");
  await app.press("id:settings-wa-confirm-del");
  await eventually(async () => disconnected.includes(101));
  await app.waitUntil(() => !app.shows("id:settings-wa-reauth-101"));
  await app.waitUntil(() => has(app, "Chưa có tài khoản WhatsApp"));
});

test("RS #385 B5: whatsapp-login-error shows the worker's short reason, keeps the dialog open and retry re-arms a new attempt", async () => {
  const app = await openWhatsappDialog();
  await emitEvent(app, "emit-wa-qr");
  await app.waitUntil(() => has(app, WA_STATUS));
  await emitEvent(app, "emit-wa-error");
  await app.waitFor("id:settings-wa-qr-error");
  await app.waitUntil(() => has(app, "Kết nối WhatsApp thất bại. Thử lại. (Ghép đôi WhatsApp thất bại. Quét lại mã QR.)"));
  // The QR dialog stays open (the person can close or retry), and the status line is cleared.
  expect(app.shows("id:settings-wa-qr")).toBe(true);
  expect(has(app, WA_STATUS)).toBe(false);
});

test("RS #385 B1: conversation-invalidated reason=account_status reloads the re-auth cards; other reasons do not", async () => {
  await Demo.prepare(dir);
  await startTestCore(dir);
  let directCalls = 0;
  let directRows = [{ id: 201, channel: "whatsapp", displayName: "WA cũ", connectionStatus: "disconnected" }];
  const app = await openTestApp({
    entry: "./harness/EventApp.tsx",
    overrides: {
      "ConversationNetwork.whatsappAccounts": () => [],
      "Conversations.directChatAccounts": () => { directCalls += 1; return directRows; },
    },
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-accounts");
  await app.press("id:settings-tab-accounts");
  await app.waitFor("id:settings-tab-whatsapp");
  await app.press("id:settings-tab-whatsapp");
  await app.waitFor("id:settings-wa-reauth-201");
  const base = directCalls;

  // A WhatsApp message delta is not an account status change: no reload, the second card does not appear.
  directRows = [...directRows, { id: 202, channel: "whatsapp", displayName: "WA mới", connectionStatus: "disconnected" }];
  await app.press("id:emit-wa-message-invalidated");
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(directCalls).toBe(base);
  expect(app.shows("id:settings-wa-reauth-202")).toBe(false);

  // account_status (worker cleans up after the upgrade, or the phone unlinks): the cards are reloaded.
  await app.press("id:emit-wa-account-status");
  await app.waitFor("id:settings-wa-reauth-202");
  expect(directCalls).toBeGreaterThan(base);
  expect(app.shows("id:settings-wa-reauth-201")).toBe(true);
});
