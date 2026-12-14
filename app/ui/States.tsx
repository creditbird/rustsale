import { cleanup, signal, Text, View } from "nsh";
import { Button } from "./Button";
import { Icon, type IconName } from "./Icon";

/** A placeholder block shown while data loads. */
export function Skeleton(props: { class?: string }) {
  return <View class={`rounded-[6px] bg-ink/8 ${props.class ?? "h-4 w-full"}`} />;
}

/**
 * A column of skeleton rows: the loading state of a list.
 *
 * RS-V4 #360 (Item 8): delays painting the gray skeleton bars by `delayMs` (default 200 ms) so
 * fast local queries (< 200 ms) never flicker while still preserving the flex layout container.
 * Pass `delayMs={0}` to show the skeleton bars immediately.
 */
export function LoadingState(props: { rows?: number; delayMs?: number }) {
  const delay = props.delayMs ?? 200;
  const showSkeleton = signal(delay <= 0);

  if (delay > 0) {
    const timer = setTimeout(() => {
      showSkeleton.set(true);
    }, delay);
    cleanup(() => clearTimeout(timer));
  }

  return (
    <View testID="loading-state" class={showSkeleton() ? "flex-1 gap-3 p-4" : "flex-1 p-4"}>
      <If when={showSkeleton()}>
        <View testID="loading-state-skeletons" class="gap-3">
          <Each of={Array.from({ length: props.rows ?? 6 }, (_, i) => i)} key={(i) => i}>
            {() => <Skeleton class="h-9 w-full" />}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** Centered message when there is nothing to show; one line says why, one says what to do. */
export function EmptyState(props: { title: string; hint?: string; icon?: IconName; testID?: string }) {
  return (
    <View testID={props.testID ?? "empty-state"} class="flex-1 items-center justify-center gap-1 p-8">
      <If when={props.icon}>{(name) => <Icon name={name()} size={20} />}</If>
      <Text class="text-center text-[15px] font-medium text-ink">{props.title}</Text>
      {props.hint ? <Text class="max-w-[360px] text-center text-[13px] text-ink-secondary">{props.hint}</Text> : null}
    </View>
  );
}

/** Centered failure with a retry; the message is the user's, not a stack. */
export function ErrorState(props: { message: string; onRetry: () => void; testID?: string }) {
  return (
    <View testID={props.testID ?? "error-state"} class="flex-1 items-center justify-center gap-3 p-8">
      <Icon name="circle-alert" size={20} class="tint-danger" />
      <Text class="text-[15px] font-medium text-ink">Đã xảy ra lỗi</Text>
      <Text class="max-w-[420px] text-center text-[13px] text-ink-secondary">{props.message}</Text>
      <Button label="Thử lại" onPress={props.onRetry} />
    </View>
  );
}
