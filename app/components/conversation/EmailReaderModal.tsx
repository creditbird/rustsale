/**
 * RS #580: Fullscreen Enterprise Email Reader Modal — Pure TSX (NSH v0.10.1).
 *
 * When open, the parent unmounts any inline `<WebView>` so this modal owns the sole `<WebView>`
 * instance across the entire app (0 duplicate WebKit processes).
 * Strictly 0 raw hex in TSX; semantic Daylight & Midnight tokens only.
 */
import { reduceMotion, Scroll, signal, Text, View, WebView } from "nsh";
import { Button as Base, Dialog, Popover, TextView } from "nsh/base";
import { BLUR_FLOAT, BLUR_SCRIM, FOCUS, Icon, IconButton, MOTION_OVERLAY, POPUP, POPUP_FROM, POPUP_MOTION, Tooltip } from "../../ui";
import type { ConversationAttachment, TimelineMessage } from "../../stores/format";
import { formatBytes } from "../../stores/conversationAdv";
import { parseEmailMessageMeta, type EmailMessageMeta } from "../../stores/emailAccounts";
import {
  buildSandboxedEmailHtml,
  cleanLegacyEmailText,
  filterEmailAttachments,
  formatEmailFullDate,
  isSenderImagesAllowed,
  openEmailExternalUrl,
  parseAuthSummary,
  parseEmailSender,
  plainTextToSimpleHtml,
  sanitizeEmailHtml,
  stripRemoteImagesForNative,
  type EmailLoadedHtml,
  type EmailPaperMode,
  type WebViewErrorLike,
} from "../../stores/emailReader";
import { AvatarCircle } from "./ConversationAvatar";
import { EmailLinkConfirm } from "./EmailLinkConfirm";

export interface EmailReaderModalProps {
  open: () => boolean;
  message: () => TimelineMessage | null;
  loadedHtml: () => EmailLoadedHtml | null;
  webViewAvailable: () => boolean;
  compactMode: () => boolean;
  onToggleCompactMode: (messageId: number) => void;
  paperMode: () => EmailPaperMode;
  onTogglePaperMode: (messageId: number) => void;
  imagesAllowedOnce: () => boolean;
  onAllowImagesOnce: (messageId: number) => void;
  onAlwaysAllowSenderImages: (senderEmail: string) => void;
  onWebViewError: (e: WebViewErrorLike) => void;
  /** RS #580 B3: a blocked WebView navigation waits here for the person's "Mở" press (never opened automatically). */
  pendingLink: () => string | null;
  onConfirmLink: (url: string) => void;
  onCancelLink: () => void;
  onReplyEmail: (m: TimelineMessage, mode: "reply" | "reply_all" | "forward") => void;
  onCopy: (m: TimelineMessage) => void;
  onOpenAttachmentFile: (att: ConversationAttachment) => void;
  onSaveAttachment: (att: ConversationAttachment) => void;
  onClose: () => void;
}

export function EmailReaderModal(props: EmailReaderModalProps) {
  const detailsOpen = signal(false);

  const msg = () => props.message();
  const meta = (): EmailMessageMeta | null => {
    const m = msg();
    return m ? parseEmailMessageMeta(m) : null;
  };
  const sender = () => parseEmailSender(meta(), msg()?.senderDisplayName);
  const fullDate = () => formatEmailFullDate(meta()?.dateHeader, msg()?.occurredAt);
  const authBadges = () => parseAuthSummary(meta()?.authSummary);
  const visibleAttachments = () => filterEmailAttachments(msg()?.attachments, meta()?.cidMap);

  const isRichHtmlCapable = () => Boolean(meta()?.hasHtml && meta()?.isRichHtml);
  const wantsRichWebView = () =>
    isRichHtmlCapable() && props.webViewAvailable() && !props.compactMode() && props.loadedHtml() !== null;

  const hasRemoteImages = () =>
    Boolean(meta()?.hasRemoteImages || props.loadedHtml()?.hasRemoteImages);
  const imagesAllowed = () =>
    props.imagesAllowedOnce() || isSenderImagesAllowed(sender().email);

  const sandboxedHtml = () => {
    const loaded = props.loadedHtml();
    if (!loaded) return "";
    return buildSandboxedEmailHtml(loaded.sanitizedHtml, {
      allowRemoteImages: imagesAllowed(),
      paperMode: props.paperMode(),
    });
  };

  const nativeHtml = () => {
    const loaded = props.loadedHtml();
    if (loaded && loaded.sanitizedHtml.trim() !== "") {
      return stripRemoteImagesForNative(sanitizeEmailHtml(loaded.sanitizedHtml));
    }
    const text = cleanLegacyEmailText(msg()?.textContent);
    return plainTextToSimpleHtml(text || "(Không có nội dung)");
  };

  return (
    <Dialog
      testID="email-reader-modal"
      backdropTestID="email-reader-modal-backdrop"
      open={props.open() && msg() !== null}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="formSheet"
      accessibilityLabel={meta()?.subject || "Đọc email toàn màn hình"}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => {
        if (!e.open) {
          detailsOpen.set(false);
          props.onClose();
        }
      }}
      backdropClass={reduceMotion() ? "bg-ink/50" : `bg-ink/50 transition-opacity ${MOTION_OVERLAY}`}
      backdropStyle={{ backdropFilter: BLUR_SCRIM }}
      class="m-auto h-[90%] w-[92%] max-w-[1060px] overflow-hidden rounded-(--radius-dialog) border border-edge bg-menu shadow-xl"
    >
      <If when={msg()}>
        {(m) => (
          <View class="min-h-0 flex-1">
            {/* Top Header Bar */}
            <View class="shrink-0 gap-2 border-b border-edge bg-panel px-5 py-3.5">
              <View class="flex-row items-center justify-between gap-3">
                <View class="min-w-0 flex-1 flex-row items-center gap-2">
                  <Icon name="mail-open" size={16} class="shrink-0 tint-accent-text" />
                  <Text testID="email-modal-subject" class="min-w-0 flex-1 truncate text-[16px] font-semibold text-ink">
                    {meta()?.subject || "(Không có tiêu đề)"}
                  </Text>
                </View>

                <View class="shrink-0 flex-row items-center gap-1">
                  <If when={wantsRichWebView()}>
                    <Base
                      testID="email-modal-paper-toggle"
                      accessibilityLabel={props.paperMode() === "dark" ? "Chuyển sang nền giấy sáng" : "Chuyển sang nền giấy tối"}
                      onPress={() => props.onTogglePaperMode(m().id)}
                      class={`flex-row items-center gap-1 rounded-[7px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                    >
                      <Icon name="eye" size={13} class="tint-ink-secondary" />
                      <Text class="text-[12px] font-medium text-ink">
                        {props.paperMode() === "dark" ? "Nền sáng" : "Nền tối"}
                      </Text>
                    </Base>
                  </If>
                  <If when={isRichHtmlCapable()}>
                    <Base
                      testID="email-modal-mode-toggle"
                      accessibilityLabel={props.compactMode() ? "Xem HTML gốc" : "Đọc gọn"}
                      onPress={() => props.onToggleCompactMode(m().id)}
                      class={`flex-row items-center gap-1 rounded-[7px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                    >
                      <Icon name={props.compactMode() ? "eye" : "file-text"} size={13} class="tint-ink-secondary" />
                      <Text class="text-[12px] font-medium text-ink">
                        {props.compactMode() ? "HTML gốc" : "Đọc gọn"}
                      </Text>
                    </Base>
                  </If>
                  <IconButton
                    testID="email-modal-reply"
                    icon="reply"
                    label="Trả lời"
                    tooltip="Trả lời"
                    onPress={() => {
                      detailsOpen.set(false);
                      props.onReplyEmail(m(), "reply");
                    }}
                  />
                  <IconButton
                    testID="email-modal-reply-all"
                    icon="users"
                    label="Trả lời tất cả"
                    tooltip="Trả lời tất cả"
                    onPress={() => {
                      detailsOpen.set(false);
                      props.onReplyEmail(m(), "reply_all");
                    }}
                  />
                  <IconButton
                    testID="email-modal-forward"
                    icon="forward"
                    label="Chuyển tiếp"
                    tooltip="Chuyển tiếp"
                    onPress={() => {
                      detailsOpen.set(false);
                      props.onReplyEmail(m(), "forward");
                    }}
                  />
                  <If when={Boolean(meta()?.listUnsubscribe)}>
                    <IconButton
                      testID="email-modal-unsubscribe"
                      icon="bell-off"
                      label="Huỷ đăng ký"
                      tooltip="Huỷ đăng ký"
                      onPress={() => {
                        const target = meta()?.listUnsubscribe;
                        if (target) void openEmailExternalUrl(target);
                      }}
                    />
                  </If>
                  <IconButton
                    testID="email-modal-copy"
                    icon="copy"
                    label="Sao chép nội dung"
                    tooltip="Sao chép nội dung"
                    onPress={() => props.onCopy(m())}
                  />
                  <IconButton
                    testID="email-modal-close"
                    icon="x"
                    label="Đóng"
                    tooltip="Đóng (Esc)"
                    onPress={() => {
                      detailsOpen.set(false);
                      props.onClose();
                    }}
                  />
                </View>
              </View>

              {/* Sender row + Details Popover */}
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                  <AvatarCircle
                    size={30}
                    name={sender().name}
                    url={m().senderAvatarUrl ?? null}
                    seed={sender().email || sender().name}
                  />
                  <View class="min-w-0 flex-1">
                    <View class="flex-row flex-wrap items-center gap-1.5">
                      <Text class="truncate text-[13px] font-semibold text-ink">{sender().name}</Text>
                      <If when={sender().email !== ""}>
                        <Text class="truncate text-[12px] text-ink-secondary">{`<${sender().email}>`}</Text>
                      </If>
                    </View>
                    <Text class="truncate text-[11px] text-ink-tertiary">
                      {[meta()?.to ? `Đến: ${meta()!.to}` : null, meta()?.cc ? `CC: ${meta()!.cc}` : null]
                        .filter(Boolean)
                        .join(" · ")}
                    </Text>
                  </View>
                </View>

                <View class="shrink-0 flex-row items-center gap-2">
                  <Text class="text-[11px] tabular-nums text-ink-tertiary">{fullDate()}</Text>
                  <Popover
                    open={detailsOpen()}
                    onOpenChange={(e) => detailsOpen.set(e.open)}
                    placement="bottom"
                    align="end"
                    offset={6}
                    margin={10}
                    closeOnEscape
                    closeOnPressOutside
                    popupClass={reduceMotion() ? undefined : POPUP_MOTION}
                    popupStyle={{ backdropFilter: BLUR_FLOAT }}
                    popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
                    popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
                    trigger={
                      <Base
                        testID="email-modal-details-btn"
                        accessibilityLabel="Chi tiết thư"
                        class={`flex-row items-center gap-1 rounded-[6px] border border-edge bg-menu px-2 py-1 cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                      >
                        <Text class="text-[11px] font-medium text-ink-secondary">Chi tiết thư</Text>
                        <Icon name="chevron-down" size={12} class="tint-ink-secondary" />
                      </Base>
                    }
                  >
                    <View testID="email-modal-details-popover" class={`w-[360px] max-w-full gap-1.5 p-3.5 ${POPUP}`}>
                      <Text class="text-[12px] font-semibold text-ink">Thông tin chi tiết email</Text>
                      <Text class="text-[11px] text-ink">{`Từ: ${meta()?.from || sender().email || sender().name}`}</Text>
                      <If when={Boolean(meta()?.to)}>
                        <Text class="text-[11px] text-ink">{`Đến: ${meta()?.to ?? ""}`}</Text>
                      </If>
                      <If when={Boolean(meta()?.cc)}>
                        <Text class="text-[11px] text-ink">{`CC: ${meta()?.cc ?? ""}`}</Text>
                      </If>
                      <If when={Boolean(meta()?.replyTo)}>
                        <Text class="text-[11px] text-ink">{`Reply-To: ${meta()?.replyTo ?? ""}`}</Text>
                      </If>
                      <Text class="text-[11px] tabular-nums text-ink">{`Thời gian: ${fullDate()}`}</Text>
                      <If when={authBadges().length > 0}>
                        <View class="mt-1 flex-row flex-wrap gap-1.5 border-t border-edge pt-2">
                          <Each of={authBadges()} key={(b) => b.protocol}>
                            {(b) => (
                              <View
                                class={`flex-row items-center gap-1 rounded-full border px-2 py-0.5 ${
                                  b().status === "pass"
                                    ? "border-success/30 bg-success/12"
                                    : b().status === "fail"
                                      ? "border-danger/30 bg-danger/12"
                                      : "border-warning/30 bg-warning/12"
                                }`}
                              >
                                <Icon
                                  name={b().status === "pass" ? "shield-check" : "triangle-alert"}
                                  size={11}
                                  class={b().status === "pass" ? "tint-success" : b().status === "fail" ? "tint-danger" : "tint-warning"}
                                />
                                <Text class={`text-[10px] font-semibold ${b().status === "pass" ? "text-success" : b().status === "fail" ? "text-danger" : "text-warning"}`}>
                                  {b().label}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </If>
                    </View>
                  </Popover>
                </View>
              </View>

              {/* Privacy banner inside modal */}
              <If when={wantsRichWebView() && hasRemoteImages() && !imagesAllowed()}>
                <View
                  testID="email-modal-privacy-banner"
                  class="flex-row flex-wrap items-center justify-between gap-2 rounded-[10px] border border-warning/30 bg-warning/10 px-3 py-2"
                >
                  <View class="min-w-0 flex-1 flex-row items-center gap-2">
                    <Icon name="shield-check" size={14} class="shrink-0 tint-warning" />
                    <Text class="min-w-0 flex-1 text-[12px] text-ink">
                      Ảnh từ nguồn ngoài đã bị chặn để bảo vệ quyền riêng tư.
                    </Text>
                  </View>
                  <View class="shrink-0 flex-row items-center gap-1.5">
                    <Base
                      testID="email-modal-show-images"
                      accessibilityLabel="Hiển thị ảnh"
                      onPress={() => props.onAllowImagesOnce(m().id)}
                      class={`rounded-[7px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                    >
                      <Text class="text-[11px] font-semibold text-ink">Hiển thị ảnh</Text>
                    </Base>
                    <If when={sender().email !== ""}>
                      <Base
                        testID="email-modal-always-images"
                        accessibilityLabel={`Luôn hiện ảnh từ ${sender().email}`}
                        onPress={() => props.onAlwaysAllowSenderImages(sender().email)}
                        class={`rounded-[7px] bg-accent px-2.5 py-1 cursor-pointer hover:bg-accent/90 ${FOCUS}`}
                      >
                        <Text class="text-[11px] font-semibold text-accent-ink">Luôn hiện từ người gửi này</Text>
                      </Base>
                    </If>
                  </View>
                </View>
              </If>
            </View>

            <EmailLinkConfirm
              url={props.pendingLink}
              onOpen={props.onConfirmLink}
              onCancel={props.onCancelLink}
              testIDPrefix="email-modal-link-confirm"
            />

            {/* Main Reader Body */}
            <View class="min-h-0 flex-1 bg-app">
              <If when={wantsRichWebView()}>
                <WebView
                  testID="email-modal-webview"
                  html={sandboxedHtml()}
                  incognito
                  javaScriptEnabled={false}
                  allowNavigation={[]}
                  scrollable
                  class="min-h-0 flex-1 w-full"
                  onError={(e) => props.onWebViewError(e)}
                />
              </If>
              <If when={!wantsRichWebView()}>
                <Scroll class="min-h-0 flex-1" contentClass="p-6">
                  <TextView
                    testID="email-modal-textview"
                    selectable
                    html={nativeHtml()}
                    links="report"
                    onLinkPress={({ url }) => {
                      void openEmailExternalUrl(url);
                    }}
                    class="text-[14px] leading-[1.6] text-ink"
                    classes={{
                      link: "text-accent-text underline cursor-pointer",
                      blockquote: "border-l-2 border-edge pl-3 text-ink-secondary",
                      code: "rounded-[6px] bg-inset px-1.5 py-0.5 text-[12px] text-ink",
                    }}
                  />
                </Scroll>
              </If>
            </View>

            {/* Bottom Attachments Bar */}
            <If when={visibleAttachments().length > 0}>
              <View class="shrink-0 flex-row flex-wrap items-center gap-2 border-t border-edge bg-panel px-5 py-2.5">
                <Icon name="paperclip" size={13} class="shrink-0 tint-ink-tertiary" />
                <Each of={visibleAttachments()} key={(a) => String(a.id)}>
                  {(att) => (
                    <View class="flex-row items-center gap-1 rounded-[8px] border border-edge bg-menu px-2 py-1">
                      <Base
                        accessibilityLabel={`Mở ${att().fileName || "tệp"}`}
                        onPress={() => props.onOpenAttachmentFile(att())}
                        class={`flex-row items-center gap-1.5 cursor-pointer ${FOCUS}`}
                      >
                        <Icon name="file-text" size={13} class="tint-ink-secondary" />
                        <Text class="max-w-[180px] truncate text-xs font-medium text-ink">
                          {att().fileName || "Tệp đính kèm"}
                        </Text>
                        <If when={typeof att().sizeBytes === "number" && (att().sizeBytes ?? 0) > 0}>
                          <Text class="text-[11px] tabular-nums text-ink-tertiary">
                            {formatBytes(att().sizeBytes ?? 0)}
                          </Text>
                        </If>
                      </Base>
                      <IconButton
                        icon="download"
                        label="Lưu tệp"
                        tooltip="Lưu tệp về máy"
                        iconSize={12}
                        class="h-6 w-6 rounded-[6px]"
                        onPress={() => props.onSaveAttachment(att())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </View>
        )}
      </If>
    </Dialog>
  );
}
