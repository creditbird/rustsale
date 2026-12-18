import { reduceMotion, Text, View } from "nsh";
import { Select as BaseSelect } from "nsh/base";
import { Icon } from "./Icon";
import { BLUR_FLOAT, FIELD, MOTION_FAST, POPUP, POPUP_FROM, POPUP_ITEM } from "./recipes";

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

/**
 * A field-looking trigger that opens a native NSH popup list (Escape & outside-press dismiss natively);
 * the trigger truncates, the popup scrolls and transitions smoothly within 150ms (honouring reduceMotion()).
 */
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
      popupClass={reduceMotion() ? POPUP : `${POPUP} transition ${MOTION_FAST}`}
      popupStyle={{ backdropFilter: BLUR_FLOAT }}
      popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
      popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
      backdropClass="bg-ink/40"
      searchClass={`mx-1 mb-1 h-8 px-2.5 ${FIELD}`}
      listClass="max-h-[280px]"
      itemClass={POPUP_ITEM}
      class="w-full"
      trigger={
        <View
          testID={props.testID ? `${props.testID}-trigger` : undefined}
          class={`group h-8 flex-row items-center justify-between gap-2 px-3 cursor-pointer disabled:cursor-default active:bg-control active:border-hairline aria-expanded:border-hairline transition-colors duration-150 ease-out ${FIELD}`}
        >
          <Text class={`min-w-0 flex-1 truncate text-[13px] transition-colors duration-150 ease-out ${title() ? "text-ink" : "text-ink-tertiary"}`}>
            {title() ?? props.placeholder ?? ""}
          </Text>
          <Icon name="chevron-down" class="tint-ink-secondary transition-transform duration-150 ease-out group-aria-expanded:rotate-180" />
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
