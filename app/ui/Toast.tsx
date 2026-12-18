import { createMotion, effect, reduceMotion, Text, View } from "nsh";
import { Button } from "./Button";
import { Icon, type IconName } from "./Icon";
import { dismiss, toast, type ToastMessage } from "../stores/toast";

const GLYPH: Record<"info" | "success" | "warning" | "danger", { icon: IconName; tint: string }> = {
  info: { icon: "circle-alert", tint: "tint-ink-secondary" },
  success: { icon: "circle-check", tint: "tint-success" },
  warning: { icon: "triangle-alert", tint: "tint-warning" },
  danger: { icon: "circle-alert", tint: "tint-danger" },
};

const TOAST_ENTER = {
  duration: 150,
  easing: "easeOut" as const,
  keyframes: { opacity: [0, 1], translateY: [8, 0] },
};

function ToastCard(props: { item: () => ToastMessage }) {
  // Created once on the UI thread; NSH's createMotion settles immediately when reduceMotion() is true.
  const enter = createMotion({ enter: TOAST_ENTER });
  let lastId = props.item().id;
  effect(() => {
    const id = props.item().id;
    if (id !== lastId) {
      lastId = id;
      if (reduceMotion()) enter.reset();
      else void enter.play(TOAST_ENTER);
    }
  });
  return (
    <View
      testID="toast-card"
      style={enter.style}
      class="flex-row items-center gap-3 rounded-[12px] border border-edge bg-menu px-4 py-3 shadow-lg"
    >
      <Icon name={GLYPH[props.item().tone].icon} class={GLYPH[props.item().tone].tint} />
      <Text testID="toast-text" class="min-w-0 flex-1 text-[13px] text-ink">{props.item().text}</Text>
      <If when={props.item().retry}>
        {(retry) => (
          <View class="pointer-events-auto">
            <Button testID="toast-retry" size="sm" label="Thử lại" onPress={() => { const run = retry(); dismiss(); run(); }} />
          </View>
        )}
      </If>
    </View>
  );
}

/**
 * The toast layer: one floating message at the bottom right, with an optional retry.
 * The layer takes no touches (`pointer-events-none`, inherited), so a message never
 * sits on a control under it (NSH 0.8.1 fails a press on a covered view); only the retry button does.
 */
export function Toast() {
  return (
    <If when={toast()}>
      {(t) => (
        <View testID="toast" class="pointer-events-none absolute bottom-6 right-6 max-w-[420px]">
          <ToastCard item={t} />
        </View>
      )}
    </If>
  );
}
