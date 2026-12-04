import { Text, View } from "nsh";
import { Button } from "./Button";
import { dismiss, toast } from "../stores/toast";

const TONE = {
  info: "border-border bg-card",
  success: "border-success bg-card",
  warning: "border-warning bg-card",
  danger: "border-destructive bg-card",
} as const;

/**
 * The toast layer: one message at the bottom right, with an optional retry.
 * The layer takes no touches (`pointer-events-none`, inherited), so a message never
 * sits on a control under it (NSH 0.8.1 fails a press on a covered view); only the retry button does.
 */
export function Toast() {
  return (
    <If when={toast()}>
      {(t) => (
        <View testID="toast" class="pointer-events-none absolute bottom-6 right-6 max-w-[420px]">
          <View class={`flex-row items-center gap-3 rounded-(--radius) border px-4 py-3 ${TONE[t().tone]}`}>
            <Text testID="toast-text" class="flex-1 text-sm text-foreground">{t().text}</Text>
            <If when={t().retry}>
              {(retry) => (
                <View class="pointer-events-auto">
                  <Button testID="toast-retry" size="sm" label="Thử lại" onPress={() => { const run = retry(); dismiss(); run(); }} />
                </View>
              )}
            </If>
          </View>
        </View>
      )}
    </If>
  );
}
