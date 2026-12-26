import { reduceMotion, Text, View, type JSX } from "nsh";
import { Select as BaseSelect } from "nsh/base";
import { Icon, type IconName } from "./Icon";
import { BLUR_FLOAT, FIELD, MOTION_FAST, POPUP, POPUP_FROM, POPUP_ITEM, PRESS } from "./recipes";
import { Tooltip } from "./Tooltip";

export interface SelectItem {
  value: string;
  title: string;
  keywords?: string[];
  disabled?: boolean;
  group?: string;
}

export interface SelectProps {
  items: SelectItem[];
  value: string | null;
  onValue: (value: string | null) => void;
  placeholder?: string;
  /** Optional text class for the trigger when showing `placeholder` (defaults to `"text-ink-tertiary"`). */
  placeholderClass?: string;
  /** What screen readers call it: what the choice is about. */
  label: string;
  testID?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  searchAccessibilityLabel?: string;
  searchTestID?: string;
  cleanable?: boolean;
  clearButtonAccessibilityLabel?: string;
  empty?: JSX.Element;
  popupClass?: string;
  leadingIcon?: IconName;
  /** Subtle active highlight when used as a filter with a non-default selection. */
  active?: boolean;
  /** Optional tooltip shown on trigger hover (e.g. full label when truncated). */
  tooltip?: string;
}

const ACTIVE_FIELD =
  "rounded-[8px] border border-accent/40 bg-accent/10 text-[13px] text-ink placeholder:text-ink-tertiary transition-colors duration-150 ease-out hover:border-accent/60 focus:border-accent/60 disabled:opacity-50";

/**
 * A field-looking trigger that opens a native NSH popup list (Escape & outside-press dismiss natively);
 * the trigger truncates, the popup scrolls and transitions smoothly within 150ms (honouring reduceMotion()).
 */
export function Select(props: SelectProps) {
  const title = () => props.items.find((i) => i.value === props.value)?.title;
  const showingClear = () => Boolean(props.cleanable && props.value !== null);
  const popupBase = () => `${POPUP}${props.popupClass ? ` ${props.popupClass}` : ""}`;

  return (
    <BaseSelect
      testID={props.testID}
      items={props.items}
      value={props.value}
      disabled={props.disabled}
      searchable={props.searchable}
      searchPlaceholder={props.searchPlaceholder}
      searchAccessibilityLabel={props.searchAccessibilityLabel}
      searchTestID={props.searchTestID}
      cleanable={props.cleanable}
      clearButtonAccessibilityLabel={props.clearButtonAccessibilityLabel ?? "Xoá lựa chọn"}
      clearButtonClass={`absolute right-1.5 top-1.5 h-5 w-5 items-center justify-center rounded-[5px] cursor-pointer disabled:cursor-default disabled:opacity-40 ${PRESS}`}
      clearButton={
        <View
          testID={props.testID ? `${props.testID}-clear` : undefined}
          class="h-5 w-5 items-center justify-center"
        >
          <Icon name="x" size={13} class={props.active ? "tint-accent" : "tint-ink-secondary"} />
        </View>
      }
      empty={props.empty}
      placeholder={props.placeholder}
      accessibilityLabel={props.label}
      onChange={({ value }) => props.onValue(value ?? null)}
      offset={4}
      popupClass={reduceMotion() ? popupBase() : `${popupBase()} transition ${MOTION_FAST}`}
      popupStyle={{ backdropFilter: BLUR_FLOAT }}
      popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
      popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
      backdropClass="bg-ink/40"
      searchClass={`mx-1 mb-1 h-8 px-2.5 ${FIELD}`}
      listClass="max-h-[280px]"
      itemClass={`${POPUP_ITEM} group`}
      class="relative w-full"
      trigger={
        <View
          testID={props.testID ? `${props.testID}-trigger` : undefined}
          tooltip={
            <Tooltip
              testID={props.testID ? `${props.testID}-tooltip` : undefined}
              text={props.tooltip ?? ""}
              disabled={!props.tooltip}
              placement="top"
              delay={250}
            />
          }
          class={`group h-8 flex-row items-center justify-between gap-2 px-3 cursor-pointer disabled:cursor-default active:bg-control active:border-hairline aria-expanded:border-hairline ${props.active ? ACTIVE_FIELD : FIELD}`}
        >
          <If when={props.leadingIcon}>
            {(icon) => (
              <Icon
                name={icon()}
                size={14}
                class={`shrink-0 transition-colors duration-150 ease-out ${props.active ? "tint-accent" : "tint-ink-secondary"}`}
              />
            )}
          </If>
          <Text
            class={`min-w-0 flex-1 truncate text-[13px] transition-colors duration-150 ease-out ${
              title()
                ? (props.active ? "font-medium text-accent-text" : "text-ink")
                : (props.placeholderClass ?? "text-ink-tertiary")
            }`}
          >
            {title() ?? props.placeholder ?? ""}
          </Text>
          <If when={!showingClear()}>
            <Icon
              name="chevron-down"
              size={14}
              class="shrink-0 tint-ink-secondary transition-transform duration-150 ease-out group-aria-expanded:rotate-180"
            />
          </If>
          <If when={showingClear()}>
            <View class="w-5 shrink-0" />
          </If>
        </View>
      }
      renderItem={(entry) => (
        <View
          testID={props.testID ? `${props.testID}-item-${entry.value}` : undefined}
          class="flex-row items-center justify-between gap-2"
        >
          <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{entry.title}</Text>
          <Icon
            name="check"
            size={14}
            class="shrink-0 tint-ink opacity-0 group-selected:opacity-100"
          />
        </View>
      )}
    />
  );
}
