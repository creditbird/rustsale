import { reduceMotion, Text } from "nsh";
import { Tooltip as BaseTooltip, type Placement } from "nsh/base";
import { MOTION_FAST } from "./recipes";

export type TooltipPlacement = Placement;

export interface TooltipProps {
  /** Text rendered inside the tooltip bubble. */
  text: string;
  placement?: Placement;
  /** Hover delay in milliseconds (default 250). */
  delay?: number;
  disabled?: boolean;
  testID?: string;
}

/**
 * Reusable OpenMausBot tooltip bubble passed via NSH 0.8.1's `tooltip` prop:
 * `<BaseButton tooltip={<Tooltip text="Chỉnh sửa" />}>...</BaseButton>`
 */
export function Tooltip(props: TooltipProps) {
  return (
    <BaseTooltip
      testID={props.testID}
      placement={props.placement ?? "top"}
      delay={props.delay ?? 250}
      disabled={props.disabled}
      class={
        reduceMotion()
          ? "rounded-[6px] bg-ink px-2 py-1 shadow-md"
          : `rounded-[6px] bg-ink px-2 py-1 shadow-md transition ${MOTION_FAST}`
      }
      startingClass={reduceMotion() ? undefined : "opacity-0 scale-95"}
      endingClass={reduceMotion() ? undefined : "opacity-0 scale-95"}
    >
      <Text class="text-xs text-app">{props.text}</Text>
    </BaseTooltip>
  );
}
