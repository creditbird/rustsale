import { Text } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS, PRESS_SCALE } from "./recipes";

export interface ChipProps {
  label: string;
  selected: boolean;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
}

/** A filter chip: a quiet pill that takes an ink wash while chosen. Not a primary action, so many can sit in a row. */
export function Chip(props: ChipProps) {
  return (
    <BaseButton
      testID={props.testID}
      selected={props.selected}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onPress={() => props.onPress()}
      class={`group h-7 max-w-[200px] items-center justify-center rounded-full border border-edge px-3 cursor-pointer disabled:cursor-default disabled:opacity-40 hover:bg-ink/6 active:bg-ink/8 selected:border-transparent selected:bg-ink/8 ${PRESS_SCALE} ${FOCUS}`}
    >
      <Text class="truncate text-xs font-medium text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink group-selected:text-ink">{props.label}</Text>
    </BaseButton>
  );
}
