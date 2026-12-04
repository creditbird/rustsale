import { Text } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { FOCUS, PRESS } from "./recipes";
import { Icon, type IconName } from "./Icon";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md";

// The primary button is the neutral ink pill: one per view. Accent is reserved for links, focus and selection.
const VARIANT: Record<ButtonVariant, string> = {
  primary: "bg-ink hover:bg-ink/90 active:bg-ink/80",
  secondary: "border border-hairline bg-transparent hover:bg-ink/6 active:bg-ink/8",
  ghost: PRESS,
  destructive: "bg-danger hover:bg-danger/90 active:bg-danger/80",
};
const LABEL: Record<ButtonVariant, string> = {
  primary: "text-app",
  secondary: "text-ink",
  ghost: "text-ink",
  destructive: "text-danger-ink",
};
const ICON_TINT: Record<ButtonVariant, string> = {
  primary: "tint-app",
  secondary: "tint-ink",
  ghost: "tint-ink",
  destructive: "tint-danger-ink",
};
const SIZE: Record<ButtonSize, string> = { sm: "h-7 gap-1.5 px-3", md: "h-8 gap-1.5 px-4" };

export interface ButtonProps {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  disabled?: boolean;
  testID?: string;
  /** Takes the keyboard focus once shown: the safe choice of a destructive confirmation. */
  autoFocus?: boolean;
  /** A 16px Lucide glyph before the label. */
  icon?: IconName;
}

/** The app's button: a pill, variants and sizes, never colours. */
export function Button(props: ButtonProps) {
  // Read inside the JSX expressions below, not here: the component runs once, so a value read in the
  // body would freeze the first variant/size and a chosen-state button would never change colour.
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      ref={(node) => {
        // Button has no autoFocus prop: take the focus once mounted, after the layout pass.
        if (props.autoFocus) setTimeout(() => node.focus(), 0);
      }}
      accessibilityLabel={props.label}
      onPress={() => props.onPress()}
      class={`flex-row items-center justify-center rounded-full ${FOCUS} disabled:opacity-40 ${SIZE[props.size ?? "md"]} ${VARIANT[props.variant ?? "secondary"]}`}
    >
      <If when={props.icon}>
        {(name) => <Icon name={name()} class={ICON_TINT[props.variant ?? "secondary"]} />}
      </If>
      <Text class={`text-[13px] font-medium ${LABEL[props.variant ?? "secondary"]}`}>{props.label}</Text>
    </BaseButton>
  );
}

export interface IconButtonProps {
  /** Required: an icon-only button has no text, so screen readers need the name. */
  label: string;
  icon: IconName;
  onPress: () => void;
  disabled?: boolean;
  testID?: string;
}

/** A 28px square, bare icon button for toolbars and rows; the name is its label. */
export function IconButton(props: IconButtonProps) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      onPress={() => props.onPress()}
      class={`h-7 w-7 items-center justify-center rounded-[6px] ${PRESS} ${FOCUS} disabled:opacity-40`}
    >
      <Icon name={props.icon} />
    </BaseButton>
  );
}
