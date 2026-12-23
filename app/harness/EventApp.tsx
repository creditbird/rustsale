// A test-only entry: the whole app plus buttons that make the core's events arrive on this engine.
// (Each test's app runs on an engine of its own, so a test cannot deliver an event from outside: the buttons call
// `emitCoreEvent`, and every screen hears it through `subscribeCoreEvents`, as it hears the native core's events.)
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import process from "process";
import { mount, signal, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { route } from "../stores/nav";
import { Button, Input } from "../ui";
import { Shell } from "../Shell";
import { useEngineCaller } from "../stores/engineOps";
import { installTestRpcBridge, rpcCall, TEST_RPC_PROGRAM } from "./testBridge";

installTestRpcBridge();

// The engine reports a country download as `catalog-progress` events while `catalog.loadCountry` is open. A test cannot
// deliver an event into this engine from outside, so the call itself makes them: first another country's (the picker must
// ignore it), then the asked country's, in the engine's snake_case payload.
useEngineCaller(async (op, args) => {
  if (op === "catalog.loadCountry") {
    const code = String((args as { code?: unknown } | undefined)?.code ?? "");
    emitCoreEvent("catalog-progress", { code: "ZZ", phase: "downloading", bytes_done: 1, bytes_total: null });
    emitCoreEvent("catalog-progress", { code, phase: "downloading", bytes_done: 12582912, bytes_total: 100663296 });
  }
  return rpcCall(`Engine.${op}`, args === undefined ? [] : [args]);
});

const message = (id: number, text: string) => ({
  id, direction: "inbound", contentType: "text", textContent: text, occurredAt: "2026-07-20T12:00:00.000Z", status: "received",
});

// A WhatsApp login event carries the attempt id the Settings dialog made up, which only the test knows (its `startWhatsappQr`
// override saw it): the test answers `Test.whatsappEvent` with the exact wire payload, and the button emits it.
async function emitFromTest(name: string, variant: string) {
  const reply = await process.run(TEST_RPC_PROGRAM, [JSON.stringify({ key: "Test.whatsappEvent", args: [name, variant] })]);
  const parsed = JSON.parse(reply.stdout) as { ok: boolean; value: unknown };
  if (parsed.ok) emitCoreEvent(name, parsed.value);
}

// RS #499: delivers one queued Telegram worker event `{ name, payload }` from the test runtime into this app engine.
async function emitTelegramFromTest() {
  const reply = await process.run(TEST_RPC_PROGRAM, [JSON.stringify({ key: "Test.telegramEvent", args: [] })]);
  const parsed = JSON.parse(reply.stdout) as { ok: boolean; value: { name?: unknown; payload?: unknown } | null };
  if (parsed.ok && parsed.value && typeof parsed.value.name === "string") {
    emitCoreEvent(parsed.value.name, parsed.value.payload ?? null);
  }
}

// RS #572 (Wave 4): delivers one queued arbitrary core event `{ name, payload }` from the test runtime.
async function emitCustomFromTest() {
  const reply = await process.run(TEST_RPC_PROGRAM, [JSON.stringify({ key: "Test.customEvent", args: [] })]);
  const parsed = JSON.parse(reply.stdout) as { ok: boolean; value: { name?: unknown; payload?: unknown } | null };
  if (parsed.ok && parsed.value && typeof parsed.value.name === "string") {
    emitCoreEvent(parsed.value.name, parsed.value.payload ?? null);
  }
}

// A 1x1 PNG: the Zalo QR dialog only needs a decodable data URL.
const ZALO_QR_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHhIqPgAAAABJRU5ErkJggg==";

// Every event the harness can deliver. A button per entry presses it; a test that needs the event while a modal covers the
// buttons (`<Dialog>` backdrops swallow presses since NSH 0.10) sends its id to the `emit-bus` field instead (`emitEvent`).
const GROUPS: { position: string; events: { id: string; label: string; run: () => void }[] }[] = [
  {
    position: "bottom-0",
    events: [
      { id: "delta", label: "delta", run: () => emitCoreEvent("conversation-message-delta", { conversationId: 1, message: message(987654, "tin mới từ sự kiện") }) },
      { id: "invalidated", label: "invalidated", run: () => emitCoreEvent("conversation-invalidated", { conversationId: 1 }) },
      { id: "updated", label: "updated", run: () => emitCoreEvent("conversation-updated", { conversationId: 1, message: message(987655, "không được hiện") }) },
      { id: "out-progress", label: "out-progress", run: () => emitCoreEvent("outreach-progress", { progress: 40, status: "running", message: "Đang gửi 2/5 L2P" }) },
      { id: "out-log", label: "out-log", run: () => emitCoreEvent("outreach-log", { message: "Dòng log L2Q khi rời màn" }) },
      { id: "out-failed", label: "out-failed", run: () => emitCoreEvent("outreach-progress", { progress: 0, status: "failed", message: "Session not found L2R" }) },
      { id: "email-log", label: "email-log", run: () => emitCoreEvent("email-outreach-log", { message: "Successfully sent email to An (an@example.test)" }) },
      { id: "email-progress", label: "email-progress", run: () => emitCoreEvent("email-outreach-progress", { progress: 50, status: "running", message: "Processed 1/2 leads" }) },
      { id: "email-complete", label: "email-complete", run: () => emitCoreEvent("email-outreach-complete", { total_sent: 2, message: "Email outreach completed. 2 emails sent." }) },
      { id: "wa-qr", label: "wa-qr", run: () => { void emitFromTest("whatsapp-qr-code", "own"); } },
      { id: "wa-qr-other", label: "wa-qr-other", run: () => { void emitFromTest("whatsapp-qr-code", "other"); } },
      { id: "wa-success", label: "wa-success", run: () => { void emitFromTest("whatsapp-login-success", "own"); } },
      { id: "wa-error", label: "wa-error", run: () => { void emitFromTest("whatsapp-login-error", "own"); } },
      { id: "tg-event", label: "tg-event", run: () => { void emitTelegramFromTest(); } },
      { id: "custom-event", label: "custom-event", run: () => { void emitCustomFromTest(); } },
      { id: "scrape", label: "scrape", run: () => emitCoreEvent("google-maps-scrape-job-event", {}) },
    ],
  },
  {
    position: "bottom-8",
    events: [
      { id: "wa-account-status", label: "wa-account-status", run: () => emitCoreEvent("conversation-invalidated", { conversationId: 0, channel: "whatsapp", reason: "account_status" }) },
      { id: "wa-message-invalidated", label: "wa-message-invalidated", run: () => emitCoreEvent("conversation-invalidated", { conversationId: 1, channel: "whatsapp", reason: "message" }) },
      { id: "job-completed", label: "job-completed", run: () => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "completed" }) },
      { id: "job-failed", label: "job-failed", run: () => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "failed" }) },
      { id: "job-cancelled", label: "job-cancelled", run: () => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "cancelled" }) },
      { id: "job-paused", label: "job-paused", run: () => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "paused" }) },
      { id: "zalo-account-status", label: "zalo-status", run: () => emitCoreEvent("conversation-invalidated", { channel: "zalo", reason: "account_status" }) },
      { id: "zalo-message", label: "zalo-msg", run: () => emitCoreEvent("conversation-invalidated", { channel: "zalo", reason: "message" }) },
    ],
  },
  {
    position: "bottom-16",
    events: [
      { id: "zalo-qr-code", label: "zalo-qr", run: () => emitCoreEvent("zalo-qr-code", { image_base64: ZALO_QR_PNG }) },
      { id: "zalo-qr-scanned", label: "zalo-scanned", run: () => emitCoreEvent("zalo-qr-scanned", { display_name: "Nguyễn An" }) },
      { id: "zalo-qr-expired", label: "zalo-expired", run: () => emitCoreEvent("zalo-qr-expired", {}) },
      { id: "zalo-qr-success", label: "zalo-success", run: () => emitCoreEvent("zalo-qr-success", {}) },
      { id: "zalo-qr-declined", label: "zalo-declined", run: () => emitCoreEvent("zalo-qr-declined", {}) },
    ],
  },
  {
    position: "bottom-24",
    events: [
      // Something other than the sidebar leaves the screen (a notification click, the tray) while a modal is open.
      { id: "route-leads", label: "route-leads", run: () => route.set("leads") },
      { id: "zalo-qr-error-code", label: "zalo-err-code", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / API 18022). Thử lại." }) },
      { id: "zalo-qr-error-http", label: "zalo-err-http", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / HTTP 200 / API 18022). Thử lại." }) },
      { id: "zalo-qr-error-bare", label: "zalo-err-bare", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -6). Thử lại." }) },
      { id: "zalo-qr-error-english", label: "zalo-err-en", run: () => emitCoreEvent("zalo-qr-error", { message: "login failed: unexpected response" }) },
      { id: "zalo-qr-error-token", label: "zalo-err-token", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9) zpw_sek=AbCdEf123. Thử lại." }) },
      { id: "zalo-qr-error-url", label: "zalo-err-url", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / http://evil.example/x?imei=1). Thử lại." }) },
      { id: "zalo-qr-error-long", label: "zalo-err-long", run: () => emitCoreEvent("zalo-qr-error", { message: `Đăng nhập Zalo thất bại (mã -9 / API ${"1".repeat(200)}). Thử lại.` }) },
      { id: "zalo-qr-error-newline", label: "zalo-err-nl", run: () => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9).\nThử lại." }) },
      { id: "zalo-qr-error-empty", label: "zalo-err-empty", run: () => emitCoreEvent("zalo-qr-error", { message: "" }) },
      { id: "zalo-qr-error-nomsg", label: "zalo-err-nomsg", run: () => emitCoreEvent("zalo-qr-error", {}) },
    ],
  },
];
const RUNNERS = new Map(GROUPS.flatMap((g) => g.events.map((e) => [e.id, e.run] as const)));

function EventApp() {
  const bus = signal("");
  return (
    <View class="flex-1">
      <Shell />
      {/* One column to the right of the sidebar (so it never covers a sidebar button); group 0 is the bottom row. */}
      <View class="absolute bottom-0 left-60 right-24 flex-col-reverse gap-1">
        <Each of={GROUPS} key={(g) => g.position}>
          {(group) => (
            <View class="flex-row flex-wrap gap-1">
              <Each of={group().events} key={(e) => e.id}>
                {(e) => <Button testID={`emit-${e().id}`} size="sm" label={e().label} onPress={e().run} />}
              </Each>
            </View>
          )}
        </Each>
      </View>
      {/* The same events by name, for a test whose modal dialog covers the buttons: type the id, then submit. */}
      <View class="absolute bottom-0 right-0 w-24">
        <Input
          testID="emit-bus"
          value={bus()}
          onValue={(v) => bus.set(v)}
          onSubmit={() => {
            const id = bus().trim();
            bus.set("");
            RUNNERS.get(id)?.();
          }}
        />
      </View>
    </View>
  );
}
mount(EventApp);
