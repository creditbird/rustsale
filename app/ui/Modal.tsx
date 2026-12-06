import { Text, View } from "nsh";
import { Dialog } from "nsh/base";
import type { JSX } from "nsh";
import { IconButton } from "./Button";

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

/** A centered dialog on the menu surface: 16px radius, hairline edge, floating so it may cast a shadow. */
export function Modal(props: ModalProps) {
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      animation="fade"
      presentation="formSheet"
      accessibilityLabel={props.title}
      closeOnEscape={!props.preventClose}
      closeOnBackdropPress={!props.preventClose}
      closeOnSwipe={!props.preventClose}
      onOpenChange={(e) => { if (!e.open && !props.preventClose) props.onClose(); }}
      backdropClass="bg-ink/40"
      class={props.class ?? "m-auto w-[420px] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"}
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
