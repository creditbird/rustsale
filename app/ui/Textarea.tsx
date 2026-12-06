import { Input as BaseInput } from "nsh/base";
import { TEXTAREA } from "./recipes";

export interface TextareaProps {
  value: string;
  onValue: (value: string) => void;
  placeholder?: string;
  testID?: string;
  onSubmit?: () => void;
  class?: string;
  autoFocus?: boolean;
  readonly?: boolean;
  maxLength?: number;
}

/** A multiline text area on the OpenMausBot field recipe (no thick focus ring). */
export function Textarea(props: TextareaProps) {
  return (
    <BaseInput
      testID={props.testID}
      value={props.value}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      readonly={props.readonly}
      maxLength={props.maxLength}
      multiline
      returnKeyType="default"
      onChange={({ value }) => props.onValue(value)}
      onSubmit={() => props.onSubmit?.()}
      class={props.class ?? TEXTAREA}
    />
  );
}
