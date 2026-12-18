import { Text } from "nsh";
import { Checkbox as Base } from "nsh/base";
import { Icon } from "./Icon";
import { FOCUS } from "./recipes";

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  testID?: string;
  disabled?: boolean;
}

/**
 * A checkbox with the theme's box; the label is part of the press target. NSH 0.8 draws no mark of its own (the app's
 * `indicator` is the mark), so the check is an `Icon` shown while `checked`: without it a ticked box was a plain black
 * square that looked the same as a pressed-but-empty one (RS #335).
 */
export function Checkbox(props: CheckboxProps) {
  return (
    <Base
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(e) => props.onChange(e.checked)}
      class={`group flex-row items-center gap-2 rounded-[6px] cursor-pointer disabled:cursor-default disabled:opacity-40 transition-colors duration-150 ease-out hover:bg-ink/4 active:bg-ink/8 ${FOCUS}`}
      indicatorClass="h-4 w-4 items-center justify-center rounded-[4px] border border-hairline bg-app transition duration-150 ease-out group-hover:border-ink/60 group-active:scale-[0.94] disabled:group-active:scale-100 motion-reduce:group-active:scale-100 checked:border-ink checked:bg-ink"
      indicator={props.checked ? <Icon name="check" size={12} class="tint-app" testID={props.testID ? `${props.testID}-tick` : undefined} /> : undefined}
    >
      {props.label ? <Text class="text-[13px] text-ink transition-colors duration-150 ease-out">{props.label}</Text> : null}
    </Base>
  );
}
