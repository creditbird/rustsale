import { Text, View } from "nsh";
import { Select as BaseSelect } from "nsh/base";
import { Icon } from "./Icon";
import { FIELD, POPUP, POPUP_ITEM } from "./recipes";

export interface SelectItem {
  value: string;
  title: string;
}

export interface SelectProps {
  items: SelectItem[];
  value: string | null;
  onValue: (value: string | null) => void;
  placeholder?: string;
  /** What screen readers call it: what the choice is about. */
  label: string;
  testID?: string;
  disabled?: boolean;
  searchable?: boolean;
}

/** A field-looking trigger that opens a popup list; the trigger truncates, the popup scrolls. */
export function Select(props: SelectProps) {
  const title = () => props.items.find((i) => i.value === props.value)?.title;
  return (
    <BaseSelect
      testID={props.testID}
      items={props.items}
      value={props.value}
      disabled={props.disabled}
      searchable={props.searchable}
      placeholder={props.placeholder}
      accessibilityLabel={props.label}
      onChange={({ value }) => props.onValue(value ?? null)}
      offset={4}
      popupClass={POPUP}
      listClass="max-h-[280px]"
      itemClass={POPUP_ITEM}
      class="w-full"
      trigger={
        <View
          testID={props.testID ? `${props.testID}-trigger` : undefined}
          class={`h-8 flex-row items-center justify-between gap-2 px-3 cursor-pointer disabled:cursor-default transition-colors duration-150 ease-out ${FIELD}`}
        >
          <Text class={`min-w-0 flex-1 truncate text-[13px] ${title() ? "text-ink" : "text-ink-tertiary"}`}>
            {title() ?? props.placeholder ?? ""}
          </Text>
          <Icon name="chevron-down" />
        </View>
      }
      renderItem={(entry) => (
        <View testID={props.testID ? `${props.testID}-item-${entry.value}` : undefined}>
          <Text class="truncate text-[13px] text-ink">{entry.title}</Text>
        </View>
      )}
    />
  );
}
