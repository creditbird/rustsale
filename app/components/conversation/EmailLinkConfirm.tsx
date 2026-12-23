/**
 * RS #580 B3 (zero-click guard): a link inside an email WebView is opened ONLY after the person presses "Mở".
 * `<WebView onError>` fires `ERR_ACCESS_DENIED` for a user click *and* for an automatic navigation (`<meta refresh>`,
 * script-less redirects), so the error alone is never a user gesture — it just raises this confirm bar.
 * Pure TSX, semantic tokens only (0 raw hex).
 */
import { Text, View } from "nsh";
import { Button, Icon } from "../../ui";

export interface EmailLinkConfirmProps {
  /** The pending external URL (already sanitised by `extractWebViewDeniedUrl`), or `null` when nothing is pending. */
  url: () => string | null;
  onOpen: (url: string) => void;
  onCancel: () => void;
  /** Distinguishes the timeline bar from the one inside the fullscreen modal. */
  testIDPrefix?: string;
}

/** Shortens a URL for the confirm bar (keeps scheme + host visible, never the whole tracking query). */
export function emailLinkDisplay(url: string, max = 72): string {
  const t = url.trim();
  return t.length <= max ? t : `${t.slice(0, max - 1)}…`;
}

export function EmailLinkConfirm(props: EmailLinkConfirmProps) {
  const p = props.testIDPrefix ?? "email-link-confirm";
  return (
    <If when={props.url()}>
      {(url) => (
        <View
          testID={p}
          class="shrink-0 flex-row items-center gap-2.5 border-b border-edge bg-menu px-4 py-2"
        >
          <Icon name="external-link" size={14} class="shrink-0 tint-ink-secondary" />
          <Text testID={`${p}-text`} class="min-w-0 flex-1 truncate text-[12px] text-ink">
            {`Mở liên kết ${emailLinkDisplay(url())}?`}
          </Text>
          <Button testID={`${p}-open`} variant="primary" size="sm" label="Mở" onPress={() => props.onOpen(url())} />
          <Button testID={`${p}-cancel`} variant="ghost" size="sm" label="Hủy" onPress={props.onCancel} />
        </View>
      )}
    </If>
  );
}
