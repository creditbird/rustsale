import { createMotion, effect, reduceMotion, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import type { JSX } from "nsh";
import { IconButton } from "./Button";
import { BLUR_SCRIM, MOTION_OVERLAY } from "./recipes";

const DEFAULT_MODAL_CLASS =
  "m-auto w-[420px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg";
/** 150ms entrance: fade + scale from 97%. `createMotion` settles at once under reduceMotion(). (`Dialog` has no `startingClass`.) */
const MODAL_ENTER = {
  duration: 150,
  easing: "easeOut" as const,
  keyframes: { opacity: [0, 1], scale: [0.97, 1] },
};

export interface ModalProps {
  open: boolean;
  title: string;
  onClose: () => void;
  children: JSX.Element;
  /** Overrides the default 420px card for wide forms and ledgers. */
  class?: string;
  /** Blocks Escape, backdrop press and swipe-to-dismiss while true (e.g. startup gate or download). */
  preventClose?: boolean;
  /** Optional testID passed to the underlying Dialog. */
  testID?: string;
}

/** A centered dialog on the menu surface: 16px radius, hairline edge, 150ms overlay motion (<=200ms ceiling) over a 6px frosted scrim. */
export function Modal(props: ModalProps) {
  const enter = createMotion();
  let wasOpen = false;
  effect(() => {
    const open = props.open;
    if (open && !wasOpen) {
      if (reduceMotion()) enter.reset();
      else void enter.play(MODAL_ENTER);
    }
    wasOpen = open;
  });
  return (
    <Dialog
      testID={props.testID}
      backdropTestID={props.testID ? `${props.testID}-backdrop` : undefined}
      open={props.open}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="formSheet"
      accessibilityLabel={props.title}
      closeOnEscape={!props.preventClose}
      closeOnBackdropPress={!props.preventClose}
      closeOnSwipe={!props.preventClose}
      onOpenChange={(e) => { if (!e.open && !props.preventClose) props.onClose(); }}
      backdropClass={reduceMotion() ? "bg-ink/40" : `bg-ink/40 transition-opacity ${MOTION_OVERLAY}`}
      backdropStyle={{ backdropFilter: BLUR_SCRIM }}
      style={enter.style}
      class={`${props.class ?? DEFAULT_MODAL_CLASS}${reduceMotion() ? "" : ` transition ${MOTION_OVERLAY}`}`}
    >
      <View class="min-h-0 flex-1 gap-4">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="min-w-0 flex-1 truncate text-[17px] font-semibold text-ink">{props.title}</Text>
          <If when={!props.preventClose}>
            <View class="shrink-0">
              <IconButton
                testID={props.testID ? `${props.testID}-close` : undefined}
                icon="x"
                label="Đóng"
                tooltip="Đóng"
                onPress={() => props.onClose()}
              />
            </View>
          </If>
        </View>
        {props.children}
      </View>
    </Dialog>
  );
}
