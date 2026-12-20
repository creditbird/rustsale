// Test-only entry for RS #129: mounts Shell alongside buttons that emit real core
// `conversation-message-delta` events on this engine for multi-channel filter testing.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, View } from "nsh";
import { emitCoreEvent } from "../stores/coreEvents";
import { Button } from "../ui";
import { Shell } from "../Shell";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();

function ChannelFilterEventApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-60 flex-row gap-1">
        <Button
          testID="emit-hidden-messenger-delta"
          size="sm"
          label="delta-fb"
          onPress={() =>
            emitCoreEvent("conversation-message-delta", {
              conversationId: 301,
              message: {
                id: 88001,
                conversationId: 301,
                channel: "messenger",
                direction: "inbound",
                contentType: "text",
                textContent: "Tin Messenger bị ẩn không được chèn",
                occurredAt: "2026-12-07T08:30:00Z",
                status: "received",
              },
            })
          }
        />
        <Button
          testID="emit-active-zalo-delta"
          size="sm"
          label="delta-zalo"
          onPress={() =>
            emitCoreEvent("conversation-message-delta", {
              conversationId: 302,
              message: {
                id: 88002,
                conversationId: 302,
                channel: "zalo",
                direction: "inbound",
                contentType: "text",
                textContent: "Tin Zalo đang bật hiện ngay",
                occurredAt: "2026-12-07T08:31:00Z",
                status: "received",
              },
            })
          }
        />
      </View>
    </View>
  );
}

mount(ChannelFilterEventApp);
