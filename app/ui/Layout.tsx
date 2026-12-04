import { Scroll, Text, View } from "nsh";
import type { JSX } from "nsh";

/**
 * A screen's frame: a 20px page title with optional one-line subtitle, the page's actions on the right,
 * then the body. Actions live here, never in the window's title bar. At most one primary button per page.
 */
export function Page(props: { title: string; subtitle?: string; subtitleTestID?: string; actions?: JSX.Element; children: JSX.Element; testID?: string }) {
  return (
    <View testID={props.testID} class="min-h-0 flex-1 bg-app">
      <View class="flex-row items-center justify-between gap-4 px-6 pb-3 pt-5">
        <View class="min-w-0 flex-1">
          <Text class="truncate text-[20px] font-semibold text-ink">{props.title}</Text>
          {props.subtitle ? <Text testID={props.subtitleTestID} class="truncate text-xs text-ink-secondary">{props.subtitle}</Text> : null}
        </View>
        {props.actions ? <View class="flex-row items-center gap-2">{props.actions}</View> : null}
      </View>
      <View class="min-h-0 flex-1">{props.children}</View>
    </View>
  );
}

/** The third zone: a detail panel on the right of the work area, meeting it on a 0.5px edge. */
export function DetailPanel(props: { children: JSX.Element; width?: number; testID?: string }) {
  return (
    <View testID={props.testID} class={`${props.width ? `w-[${props.width}px]` : "w-[340px]"} shrink-0 border-l-[0.5px] border-edge bg-panel`}>
      <Scroll class="min-h-0 flex-1">
        <View class="gap-4 p-4">{props.children}</View>
      </Scroll>
    </View>
  );
}

/** A titled group inside a page or panel: a 17px section title over its content, no card around it. */
export function Section(props: { title: string; hint?: string; children: JSX.Element }) {
  return (
    <View class="gap-2">
      <View class="gap-0.5">
        <Text class="text-[15px] font-semibold text-ink">{props.title}</Text>
        {props.hint ? <Text class="text-xs text-ink-secondary">{props.hint}</Text> : null}
      </View>
      {props.children}
    </View>
  );
}
