import { Text } from "nsh";
import { Button as BaseButton, type Placement } from "nsh/base";
import { FOCUS, PRESS } from "./recipes";
import { Icon, type IconName } from "./Icon";
import { Tooltip } from "./Tooltip";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "destructive";
export type ButtonSize = "sm" | "md";
export type IconButtonSize = "sm" | "md";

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
const ICON_BTN_SIZE: Record<IconButtonSize, string> = { sm: "h-7 w-7", md: "h-8 w-8" };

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
  /** Optional tooltip shown on hover/focus. */
  tooltip?: string;
  tooltipSide?: Placement;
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
      tooltip={
        props.tooltip
          ? <Tooltip text={props.tooltip} placement={props.tooltipSide ?? "top"} delay={250} />
          : undefined
      }
      onPress={() => props.onPress()}
      class={`flex-row items-center justify-center rounded-full cursor-pointer disabled:cursor-default transition duration-150 ease-out active:scale-[0.98] disabled:active:scale-100 ${FOCUS} disabled:opacity-40 ${SIZE[props.size ?? "md"]} ${VARIANT[props.variant ?? "secondary"]}`}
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
  /** Tooltip text on hover/focus; defaults to `label`. */
  tooltip?: string;
  /** Tooltip placement (default `"top"`). */
  tooltipSide?: Placement;
  /** Compact 28px (`"sm"`, default) or standard 32px (`"md"`). */
  size?: IconButtonSize;
  /** Extra classes appended to the button host. */
  class?: string;
  /** Optional tint/size classes for the inner `<Icon>`. */
  iconClass?: string;
  /** Optional icon pixel size (default 16). */
  iconSize?: number;
}

/** A compact bare Lucide icon button with an NSH Tooltip for toolbars and rows. */
export function IconButton(props: IconButtonProps) {
  return (
    <BaseButton
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.label}
      tooltip={
        <Tooltip
          testID={props.testID ? `${props.testID}-tooltip` : undefined}
          text={props.tooltip ?? props.label}
          placement={props.tooltipSide ?? "top"}
          delay={250}
        />
      }
      onPress={() => props.onPress()}
      class={`${ICON_BTN_SIZE[props.size ?? "sm"]} items-center justify-center rounded-[8px] cursor-pointer disabled:cursor-default transition duration-150 ease-out active:scale-[0.96] disabled:active:scale-100 ${PRESS} ${FOCUS} disabled:opacity-40 ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={props.iconSize} class={props.iconClass ?? "tint-ink-secondary"} />
    </BaseButton>
  );
}
