import { Text, View } from "nsh";
import { Switch as Base } from "nsh/base";
import { FOCUS } from "./recipes";

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  hint?: string;
  testID?: string;
  disabled?: boolean;
  accessibilityLabel?: string;
  class?: string;
}

/**
 * Styled toggle switch wrapping `nsh/base` `Switch` (0 raw hex, semantic tokens only, 150ms motion respecting reduceMotion).
 * Track and thumb are explicitly styled so they render crisply in both Daylight and Midnight.
 */
export function Switch(props: SwitchProps) {
  return (
    <Base
      testID={props.testID}
      checked={props.checked}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      onChange={(e) => props.onChange(e.checked)}
      class={
        props.class ??
        `flex-row items-center gap-2.5 rounded-[8px] cursor-pointer disabled:cursor-default disabled:opacity-50 ${FOCUS}`
      }
      trackClass="h-5 w-9 shrink-0 rounded-full border border-edge bg-control p-0.5 transition-colors duration-150 ease-out motion-reduce:transition-none checked:border-accent checked:bg-accent disabled:opacity-50"
      thumbClass="h-3.5 w-3.5 rounded-full bg-accent-ink shadow-sm transition-transform duration-150 ease-out motion-reduce:transition-none checked:translate-x-4"
    >
      {props.label || props.hint ? (
        <View class="min-w-0 flex-1 gap-0.5">
          {props.label ? <Text class="text-[13px] font-medium text-ink">{props.label}</Text> : null}
          {props.hint ? <Text class="text-xs text-ink-secondary">{props.hint}</Text> : null}
        </View>
      ) : null}
    </Base>
  );
}
