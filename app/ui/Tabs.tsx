import { Text } from "nsh";
import { Tab, Tabs as BaseTabs } from "nsh/base";
import { FOCUS } from "./recipes";

export interface TabItem {
  id: string;
  label: string;
  testID?: string;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onValue: (id: string) => void;
  /** What screen readers call the list: what the tabs switch. */
  label: string;
  /** "line" underlines the chosen tab; "pill" is a segmented control. Default "line". */
  kind?: "line" | "pill";
}

/** Tabs that switch the sections of one place. Arrow keys move between them; the indicator follows the chosen tab. */
export function Tabs(props: TabsProps) {
  // RS #424: a closure, so `props.kind` is read in the bindings below and follows changes (the body runs once).
  const pill = () => props.kind === "pill";
  return (
    <BaseTabs
      orientation="horizontal"
      accessibilityLabel={props.label}
      class={pill() ? "flex-row self-start gap-1 rounded-[8px] bg-ink/6 p-1" : "flex-row gap-4 border-b-[0.5px] border-edge"}
      indicatorClass={pill() ? "inset-y-1 rounded-[6px] bg-app shadow-sm" : "bottom-0 h-0.5 bg-ink"}
    >
      <Each of={props.items} key={(t) => t.id}>
        {(t) => (
          <Tab
            testID={t().testID}
            selected={props.value === t().id}
            onPress={() => props.onValue(t().id)}
            class={`group cursor-pointer disabled:cursor-default disabled:opacity-40 ${pill() ? "rounded-[6px] px-3 py-1 hover:bg-ink/6 active:bg-ink/8" : "rounded-[6px] px-1 py-2 hover:bg-ink/4 active:bg-ink/8"} transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 motion-reduce:active:scale-100 ${FOCUS}`}
          >
            <Text class="text-[13px] font-medium text-ink-secondary transition-colors duration-150 ease-out group-hover:text-ink group-selected:text-ink">{t().label}</Text>
          </Tab>
        )}
      </Each>
    </BaseTabs>
  );
}
