import { Text } from "nsh";
import { Checkbox as Base } from "nsh/base";
import { FOCUS } from "./recipes";

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  testID?: string;
  disabled?: boolean;
}

/** A checkbox with the theme's box; the label is part of the press target. */
export function Checkbox(props: CheckboxProps) {
  return (
    <Base
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.checked)}
      class={`flex-row items-center gap-2 rounded-[6px] cursor-pointer disabled:cursor-default disabled:opacity-40 ${FOCUS}`}
      indicatorClass="h-4 w-4 items-center justify-center rounded-[4px] border border-hairline bg-app checked:border-ink checked:bg-ink"
    >
      {props.label ? <Text class="text-[13px] text-ink">{props.label}</Text> : null}
    </Base>
  );
}
