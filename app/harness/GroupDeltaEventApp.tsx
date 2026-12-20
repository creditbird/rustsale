// Test-only entry for RS #432: mounts Shell alongside buttons that emit real `conversation-message-delta` events (group messages
// with a sender name on Zalo / WhatsApp / Messenger) on this engine.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { Button } from "../ui";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();

const delta = (id: number, conversationId: number, channel: string, text: string, sender: string) =>
  emitCoreEvent("conversation-message-delta", {
    conversationId,
    channel,
    message: {
      id,
      conversationId,
      channel,
      direction: "inbound",
      contentType: "text",
      textContent: text,
      senderDisplayName: sender,
      occurredAt: "2026-12-18T10:05:00Z",
      status: "received",
      reactions: [],
    },
  });

function GroupDeltaEventApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-60 flex-row gap-1">
        <Button testID="emit-zalo-group-delta" size="sm" label="delta-zalo" onPress={() => delta(4202, 921, "zalo", "Giá bao nhiêu?", "Bình Nguyễn")} />
        <Button testID="emit-wa-group-delta" size="sm" label="delta-wa" onPress={() => delta(4311, 931, "whatsapp", "WA mới", "Hà")} />
        <Button testID="emit-fb-group-delta" size="sm" label="delta-fb" onPress={() => delta(4312, 932, "messenger", "FB mới", "Hùng")} />
      </View>
    </View>
  );
}

mount(GroupDeltaEventApp);
