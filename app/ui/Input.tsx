import { Input as BaseInput } from "nsh/base";
import { FIELD, FOCUS } from "./recipes";

export interface InputProps {
  value: string;
  onValue: (value: string) => void;
  placeholder?: string;
  testID?: string;
  onSubmit?: () => void;
  multiline?: boolean;
  /** Masks entered characters for secrets such as passwords. */
  masked?: boolean;
  class?: string;
  /** Takes the keyboard focus once shown: a field in a dialog that opens to be typed in. */
  autoFocus?: boolean;
}

/** A single-line text field on the theme's field recipe (32px, 8px radius). */
export function Input(props: InputProps) {
  return (
    <BaseInput
      testID={props.testID}
      value={props.value}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      multiline={props.multiline}
      masked={props.masked}
      returnKeyType={props.multiline ? "default" : "search"}
      onChange={({ value }) => props.onValue(value)}
      onSubmit={() => props.onSubmit?.()}
      class={props.class ?? `h-8 px-3 text-[13px] ${FIELD} ${FOCUS}`}
    />
  );
}
