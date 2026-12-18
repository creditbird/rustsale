import { createMotion, effect, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "./Button";
import { Icon, type IconName } from "./Icon";
import { dismiss, toast, type ToastMessage } from "../stores/toast";
import { BLUR_FLOAT, GLASS_SURFACE } from "./recipes";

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

/** 150ms exit: fade + 8px drop; the card stays mounted for exactly this long (0 under reduceMotion()). */
const TOAST_EXIT = {
  duration: 150,
  easing: "easeOut" as const,
  keyframes: { opacity: [1, 0], translateY: [0, 8] },
};
const TOAST_EXIT_MS = 150;

function ToastCard(props: { item: () => ToastMessage; leaving: () => boolean }) {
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
  // A toast that comes back while it is leaving (same card, no remount) replays its entrance instead of staying faded.
  let wasLeaving = false;
  effect(() => {
    const leaving = props.leaving();
    if (leaving && !reduceMotion()) void enter.play(TOAST_EXIT);
    else if (!leaving && wasLeaving) {
      if (reduceMotion()) enter.reset();
      else void enter.play(TOAST_ENTER);
    }
    wasLeaving = leaving;
  });
  return (
    <View
      testID="toast-card"
      style={{ ...enter.style, backdropFilter: BLUR_FLOAT }}
      class={`flex-row items-center gap-3 rounded-[12px] border border-edge ${GLASS_SURFACE} px-4 py-3 shadow-lg`}
    >
      <Icon name={GLYPH[props.item().tone].icon} class={GLYPH[props.item().tone].tint} />
      <Text testID="toast-text" class="min-w-0 flex-1 text-[13px] text-ink">{props.item().text}</Text>
      <If when={props.item().retry}>
        {(retry) => (
          <View class="pointer-events-auto">
            <Button
              testID="toast-retry"
              size="sm"
              label="Thử lại"
              disabled={props.leaving()}
              onPress={() => {
                // N4: the card is on its way out (150ms); a late press must not run the action.
                if (props.leaving()) return;
                const run = retry();
                dismiss();
                run();
              }}
            />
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
  // Keep the last toast on screen for the 150ms exit, then drop it (at once under reduceMotion()).
  const shown = signal<ToastMessage | null>(null);
  const leaving = signal(false);
  let exitTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const t = toast();
    if (exitTimer !== null) {
      clearTimeout(exitTimer);
      exitTimer = null;
    }
    if (t) {
      leaving.set(false);
      shown.set(t);
    } else if (shown() !== null) {
      if (reduceMotion()) {
        shown.set(null);
        return;
      }
      leaving.set(true);
      exitTimer = setTimeout(() => {
        exitTimer = null;
        shown.set(null);
        leaving.set(false);
      }, TOAST_EXIT_MS);
    }
  });
  return (
    <If when={shown()}>
      {(t) => (
        <View testID="toast" class="pointer-events-none absolute bottom-6 right-6 max-w-[420px]">
          <ToastCard item={t} leaving={leaving} />
        </View>
      )}
    </If>
  );
}
