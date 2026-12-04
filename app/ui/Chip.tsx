import { Text } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS } from "./recipes";

export interface ChipProps {
  label: string;
  selected: boolean;
  onPress: () => void;
  testID?: string;
}

/** A filter chip: a quiet pill that takes an ink wash while chosen. Not a primary action, so many can sit in a row. */
export function Chip(props: ChipProps) {
  return (
    <BaseButton
      testID={props.testID}
      selected={props.selected}
      accessibilityLabel={props.label}
      onPress={() => props.onPress()}
      class={`group h-7 max-w-[200px] items-center justify-center rounded-full border border-edge px-3 hover:bg-ink/6 active:bg-ink/8 selected:border-transparent selected:bg-ink/8 ${FOCUS}`}
    >
      <Text class="truncate text-xs font-medium text-ink-secondary group-selected:text-ink">{props.label}</Text>
    </BaseButton>
  );
}
