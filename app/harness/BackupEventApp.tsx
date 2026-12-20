// A test-only entry (RS #422): the whole app plus a probe that counts the core events the Settings backup/restore card emits.
// A test cannot hear an app's events from outside (each test's app runs on an engine of its own), so the probe listens in here.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, signal, Text, View } from "nsh";
import { Shell } from "../Shell";
import { subscribeCoreEvents } from "../stores/coreEventSource";
import { installTestRpcBridge } from "./testBridge";

installTestRpcBridge();

const invalidated = signal(0);
subscribeCoreEvents((name) => {
  if (name === "conversation-invalidated") invalidated.set(invalidated() + 1);
});

function BackupEventApp() {
  return (
    <View class="flex-1">
      <Shell />
      <View class="absolute bottom-0 left-60">
        <Text testID="probe-invalidated" class="text-[10px] text-ink">{`invalidated:${invalidated()}`}</Text>
      </View>
    </View>
  );
}

mount(BackupEventApp);
