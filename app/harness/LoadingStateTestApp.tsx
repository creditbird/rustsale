// Headless test entry for RS-V4 #360 Item 8: verifies `LoadingState` 200ms skeleton delay,
// `delayMs={0}` immediate mode, and clean unmount cancellation.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, signal, View } from "nsh";
import { Button, LoadingState } from "../ui";

function LoadingStateTestApp() {
  const mode = signal<"delayed" | "immediate" | "hidden">("delayed");
  return (
    <View class="flex-1 gap-3 bg-app p-4">
      <View class="flex-row gap-2">
        <Button testID="ls-mode-delayed" label="Delayed" onPress={() => mode.set("delayed")} />
        <Button testID="ls-mode-immediate" label="Immediate" onPress={() => mode.set("immediate")} />
        <Button testID="ls-mode-hidden" label="Hidden" onPress={() => mode.set("hidden")} />
      </View>
      <If when={mode() === "delayed"}>
        <LoadingState rows={4} />
      </If>
      <If when={mode() === "immediate"}>
        <LoadingState rows={3} delayMs={0} />
      </If>
    </View>
  );
}

mount(LoadingStateTestApp);
