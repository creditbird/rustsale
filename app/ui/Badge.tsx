import { Text, View } from "nsh";

export type BadgeTone = "neutral" | "success" | "warning" | "danger" | "accent";
const TONE: Record<BadgeTone, string> = {
  neutral: "bg-ink/8",
  success: "bg-success/15",
  warning: "bg-warning/15",
  danger: "bg-danger/15",
  accent: "bg-accent/15",
};
const TEXT: Record<BadgeTone, string> = {
  neutral: "text-ink-secondary",
  success: "text-success",
  warning: "text-warning",
  danger: "text-danger",
  accent: "text-accent-text",
};

/** A small status pill; neutral unless the status carries meaning. One line only: a label that does not fit is cut with an ellipsis (the full text is the accessibility label). */
export function Badge(props: { label: string; tone?: BadgeTone; testID?: string }) {
  // RS #424: `props.tone` is read inside the class bindings, never in the body. The body runs once, so a tone read there froze
  // the first colour: a badge that went from "Đã kết nối" to "Đã ngắt" kept its green fill.
  return (
    <View testID={props.testID} accessibilityLabel={props.label} class={`min-w-0 max-w-full self-start rounded-full px-2 py-0.5 ${TONE[props.tone ?? "neutral"]}`}>
      <Text testID={props.testID === undefined ? undefined : `${props.testID}-text`} class={`truncate text-xs font-medium ${TEXT[props.tone ?? "neutral"]}`}>{props.label}</Text>
    </View>
  );
}
