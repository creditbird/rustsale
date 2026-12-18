import { View, type InputRef } from "nsh";
import { Button as BaseButton, Input as BaseInput } from "nsh/base";
import { Icon } from "./Icon";
import { FIELD, PRESS_SCALE } from "./recipes";
import { Tooltip } from "./Tooltip";

export interface InputProps {
  value: string;
  onValue: (value: string) => void;
  placeholder?: string;
  testID?: string;
  onSubmit?: () => void;
  multiline?: boolean;
  /** Masks entered characters for secrets such as passwords. */
  masked?: boolean;
  /** Visual variant: `"default"` bordered field or `"search"` quiet toolbar field. */
  variant?: "default" | "search";
  /** Shows a trailing quick-clear `X` button whenever the field has text (automatic for `variant="search"`). */
  clearable?: boolean;
  class?: string;
  /** Takes the keyboard focus once shown: a field in a dialog that opens to be typed in. */
  autoFocus?: boolean;
  /** Receives the underlying input's ref (default and multiline fields) for `focus`, `setSelection` and `insertText`. */
  inputRef?: (ref: InputRef) => void;
  /** The caret or selection moved (UTF-16 units); default and multiline fields only. */
  onSelectionChange?: (range: { start: number; end: number }) => void;
  /** The field took the focus; default and multiline fields only. */
  onFocus?: () => void;
  /** The field lost the focus; default and multiline fields only. */
  onBlur?: () => void;
}

/** A single-line text field on the OpenMausBot field recipe (no thick focus ring). */
export function Input(props: InputProps) {
  let inputRef: InputRef | null = null;
  const isSearch = () =>
    !props.multiline && !props.masked && (props.variant === "search" || Boolean(props.clearable));

  return (
    <>
      <If when={!isSearch()}>
        <BaseInput
          testID={props.testID}
          value={props.value}
          placeholder={props.placeholder}
          autoFocus={props.autoFocus}
          ref={(r) => props.inputRef?.(r)}
          onSelectionChange={(e) => props.onSelectionChange?.(e)}
          onFocus={() => props.onFocus?.()}
          onBlur={() => props.onBlur?.()}
          multiline={props.multiline}
          masked={props.masked}
          returnKeyType={props.multiline ? "default" : "search"}
          onChange={({ value }) => props.onValue(value)}
          onSubmit={() => props.onSubmit?.()}
          class={props.class ?? `h-8 px-3 ${FIELD}`}
        />
      </If>
      <If when={isSearch()}>
        <View
          testID={props.testID ? `${props.testID}-box` : undefined}
          class={
            props.class ??
            `h-8 flex-row items-center gap-1.5 rounded-[8px] border px-2.5 transition-colors duration-150 ease-out ${
              props.variant === "search"
                ? "border-transparent bg-inset hover:border-edge focus-within:border-hairline"
                : "border-edge bg-inset hover:border-hairline focus-within:border-hairline"
            }`
          }
        >
          <If when={props.variant === "search"}>
            <Icon name="search" size={14} class="tint-ink-tertiary shrink-0" />
          </If>
          <BaseInput
            ref={(r) => {
              inputRef = r;
            }}
            testID={props.testID}
            value={props.value}
            placeholder={props.placeholder}
            autoFocus={props.autoFocus}
            returnKeyType="search"
            onChange={({ value }) => props.onValue(value)}
            onSubmit={() => props.onSubmit?.()}
            class="h-full min-w-0 flex-1 border-0 bg-transparent px-0 text-[13px] text-ink placeholder:text-ink-tertiary"
          />
          <If when={props.value.length > 0}>
            <BaseButton
              testID={props.testID ? `${props.testID}-clear` : undefined}
              accessibilityLabel="Xoá nội dung"
              tooltip={<Tooltip text="Xoá nội dung" placement="top" delay={250} />}
              onPress={() => {
                props.onValue("");
                inputRef?.focus();
              }}
              class={`h-5 w-5 shrink-0 items-center justify-center rounded-[5px] cursor-pointer disabled:cursor-default hover:bg-ink/6 active:bg-ink/8 ${PRESS_SCALE}`}
            >
              <Icon name="x" size={13} class="tint-ink-tertiary" />
            </BaseButton>
          </If>
        </View>
      </If>
    </>
  );
}
