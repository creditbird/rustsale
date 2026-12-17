// A test-only entry: the whole app plus buttons that make the core's events arrive on this engine.
// (Each test's app runs on an engine of its own, so a test cannot deliver an event from outside: the buttons call
// `emitCoreEvent`, and every screen hears it through `subscribeCoreEvents`, as it hears the native core's events.)
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import process from "process";
import { mount, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { Button } from "../ui";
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

// A 1x1 PNG: the Zalo QR dialog only needs a decodable data URL.
const ZALO_QR_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHhIqPgAAAABJRU5ErkJggg==";

function EventApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-0 flex-row gap-1">
        <Button testID="emit-delta" size="sm" label="delta" onPress={() => emitCoreEvent("conversation-message-delta", { conversationId: 1, message: message(987654, "tin mới từ sự kiện") })} />
        <Button testID="emit-invalidated" size="sm" label="invalidated" onPress={() => emitCoreEvent("conversation-invalidated", { conversationId: 1 })} />
        <Button testID="emit-updated" size="sm" label="updated" onPress={() => emitCoreEvent("conversation-updated", { conversationId: 1, message: message(987655, "không được hiện") })} />
        <Button testID="emit-out-progress" size="sm" label="out-progress" onPress={() => emitCoreEvent("outreach-progress", { progress: 40, status: "running", message: "Đang gửi 2/5 L2P" })} />
        <Button testID="emit-out-log" size="sm" label="out-log" onPress={() => emitCoreEvent("outreach-log", { message: "Dòng log L2Q khi rời màn" })} />
        <Button testID="emit-out-failed" size="sm" label="out-failed" onPress={() => emitCoreEvent("outreach-progress", { progress: 0, status: "failed", message: "Session not found L2R" })} />
        <Button testID="emit-email-log" size="sm" label="email-log" onPress={() => emitCoreEvent("email-outreach-log", { message: "Successfully sent email to An (an@example.test)" })} />
        <Button testID="emit-email-progress" size="sm" label="email-progress" onPress={() => emitCoreEvent("email-outreach-progress", { progress: 50, status: "running", message: "Processed 1/2 leads" })} />
        <Button testID="emit-email-complete" size="sm" label="email-complete" onPress={() => emitCoreEvent("email-outreach-complete", { total_sent: 2, message: "Email outreach completed. 2 emails sent." })} />
        <Button testID="emit-wa-qr" size="sm" label="wa-qr" onPress={() => { void emitFromTest("whatsapp-qr-code", "own"); }} />
        <Button testID="emit-wa-qr-other" size="sm" label="wa-qr-other" onPress={() => { void emitFromTest("whatsapp-qr-code", "other"); }} />
        <Button testID="emit-wa-success" size="sm" label="wa-success" onPress={() => { void emitFromTest("whatsapp-login-success", "own"); }} />
        <Button testID="emit-wa-error" size="sm" label="wa-error" onPress={() => { void emitFromTest("whatsapp-login-error", "own"); }} />
        <Button testID="emit-scrape" size="sm" label="scrape" onPress={() => emitCoreEvent("google-maps-scrape-job-event", {})} />
      </View>
      <View class="absolute bottom-8 left-0 flex-row gap-1">
        <Button testID="emit-wa-account-status" size="sm" label="wa-account-status" onPress={() => emitCoreEvent("conversation-invalidated", { conversationId: 0, channel: "whatsapp", reason: "account_status" })} />
        <Button testID="emit-wa-message-invalidated" size="sm" label="wa-message-invalidated" onPress={() => emitCoreEvent("conversation-invalidated", { conversationId: 1, channel: "whatsapp", reason: "message" })} />
        <Button testID="emit-job-completed" size="sm" label="job-completed" onPress={() => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "completed" })} />
        <Button testID="emit-job-failed" size="sm" label="job-failed" onPress={() => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "failed" })} />
        <Button testID="emit-job-cancelled" size="sm" label="job-cancelled" onPress={() => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "cancelled" })} />
        <Button testID="emit-job-paused" size="sm" label="job-paused" onPress={() => emitCoreEvent("google-maps-scrape-job-event", { job_id: "j1", sequence: 9, status: "paused" })} />
        <Button testID="emit-zalo-account-status" size="sm" label="zalo-status" onPress={() => emitCoreEvent("conversation-invalidated", { channel: "zalo", reason: "account_status" })} />
        <Button testID="emit-zalo-message" size="sm" label="zalo-msg" onPress={() => emitCoreEvent("conversation-invalidated", { channel: "zalo", reason: "message" })} />
      </View>
      <View class="absolute bottom-16 left-0 flex-row gap-1">
        <Button testID="emit-zalo-qr-code" size="sm" label="zalo-qr" onPress={() => emitCoreEvent("zalo-qr-code", { image_base64: ZALO_QR_PNG })} />
        <Button testID="emit-zalo-qr-scanned" size="sm" label="zalo-scanned" onPress={() => emitCoreEvent("zalo-qr-scanned", { display_name: "Nguyễn An" })} />
        <Button testID="emit-zalo-qr-expired" size="sm" label="zalo-expired" onPress={() => emitCoreEvent("zalo-qr-expired", {})} />
        <Button testID="emit-zalo-qr-success" size="sm" label="zalo-success" onPress={() => emitCoreEvent("zalo-qr-success", {})} />
        <Button testID="emit-zalo-qr-declined" size="sm" label="zalo-declined" onPress={() => emitCoreEvent("zalo-qr-declined", {})} />
      </View>
      <View class="absolute bottom-24 left-0 flex-row gap-1">
        <Button testID="emit-zalo-qr-error-code" size="sm" label="zalo-err-code" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / API 18022). Thử lại." })} />
        <Button testID="emit-zalo-qr-error-http" size="sm" label="zalo-err-http" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / HTTP 200 / API 18022). Thử lại." })} />
        <Button testID="emit-zalo-qr-error-bare" size="sm" label="zalo-err-bare" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -6). Thử lại." })} />
        <Button testID="emit-zalo-qr-error-english" size="sm" label="zalo-err-en" onPress={() => emitCoreEvent("zalo-qr-error", { message: "login failed: unexpected response" })} />
        <Button testID="emit-zalo-qr-error-token" size="sm" label="zalo-err-token" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9) zpw_sek=AbCdEf123. Thử lại." })} />
        <Button testID="emit-zalo-qr-error-url" size="sm" label="zalo-err-url" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9 / http://evil.example/x?imei=1). Thử lại." })} />
        <Button testID="emit-zalo-qr-error-long" size="sm" label="zalo-err-long" onPress={() => emitCoreEvent("zalo-qr-error", { message: `Đăng nhập Zalo thất bại (mã -9 / API ${"1".repeat(200)}). Thử lại.` })} />
        <Button testID="emit-zalo-qr-error-newline" size="sm" label="zalo-err-nl" onPress={() => emitCoreEvent("zalo-qr-error", { message: "Đăng nhập Zalo thất bại (mã -9).\nThử lại." })} />
        <Button testID="emit-zalo-qr-error-empty" size="sm" label="zalo-err-empty" onPress={() => emitCoreEvent("zalo-qr-error", { message: "" })} />
        <Button testID="emit-zalo-qr-error-nomsg" size="sm" label="zalo-err-nomsg" onPress={() => emitCoreEvent("zalo-qr-error", {})} />
      </View>
    </View>
  );
}
mount(EventApp);
