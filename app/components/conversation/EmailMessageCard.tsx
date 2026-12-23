/**
 * RS #580: Enterprise Email Document Card (Gmail / Outlook / Proton UX) — Pure TSX (NSH v0.10.1).
 *
 * Strict invariants:
 * - ZERO per-row `signal()` or `effect()` calls (safe inside virtualized `<List>`).
 * - ZERO raw hex colors (100% semantic Daylight & Midnight theme tokens).
 * - At most ONE `<WebView>` mounted across the entire app (controlled by parent `isActiveWebView`).
 * - `<WebView>` runs strictly sandboxed (`incognito`, `javaScriptEnabled={false}`, `allowNavigation={[]}`).
 * - Simple B2B / compact / fallback emails render natively via `<TextView selectable html={...} links="report" />`.
 */
import { Image, reduceMotion, Text, View, WebView } from "nsh";
import { Button as Base, Popover, TextView } from "nsh/base";
import { BLUR_FLOAT, FOCUS, Icon, IconButton, POPUP, POPUP_FROM, POPUP_ITEM, POPUP_MOTION, PRESS, Tooltip } from "../../ui";
import type { ConversationAttachment, TimelineMessage } from "../../stores/format";
import {
  formatBytes,
  isImageAttachment,
  outboundStatusKind,
  safeMediaUrl,
  type AccountMetaBrief,
  type AttachmentMediaPayload,
} from "../../stores/conversationAdv";
import { accountColorSpec } from "../../stores/accounts";
import { parseEmailMessageMeta, type EmailMessageMeta } from "../../stores/emailAccounts";
import {
  buildSandboxedEmailHtml,
  cleanLegacyEmailSnippet,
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
  splitQuotedHtml,
  splitQuotedPlainText,
  type EmailLoadedHtml,
  type EmailPaperMode,
  type WebViewErrorLike,
} from "../../stores/emailReader";
import { localizeSendError } from "../../stores/channelAccountStatus";
import { AvatarCircle } from "./ConversationAvatar";
import { ChannelBadge } from "./ChannelBadge";

export interface EmailMessageCardProps {
  row: () => TimelineMessage;
  isPinned: () => boolean;
  isHighlighted: () => boolean;
  showChannelChip?: () => boolean;
  /** True when the thread has >= 2 email messages (enables Gmail collapse/expand on header click). */
  isMultiEmailThread: () => boolean;
  /** True when this card is expanded (newest email defaults expanded; older emails default collapsed 1-line). */
  expanded: () => boolean;
  onToggleExpand: (messageId: number) => void;
  /** True when this is the newest email in the thread (shows bottom quick Reply / Reply All / Forward bar). */
  isLastEmail: () => boolean;
  /** Quoted text (`•••`) expanded state, owned outside `<List>`. */
  quoteExpanded: () => boolean;
  onToggleQuote: (messageId: number) => void;
  /** Controlled `Chi tiết thư` Popover state, owned outside `<List>`. */
  detailsOpen: () => boolean;
  onDetailsOpenChange: (messageId: number, open: boolean) => void;
  /** Controlled `⋯` More Menu Popover state, owned outside `<List>`. */
  moreMenuOpen: () => boolean;
  onMoreMenuOpenChange: (messageId: number, open: boolean) => void;
  /** Loaded & cid-resolved HTML spool data for this message (if any), owned outside `<List>`. */
  loadedHtml: () => EmailLoadedHtml | null;
  /** Whether `<WebView>` is available on this platform/runtime. */
  webViewAvailable: () => boolean;
  /** True iff THIS message currently owns the single mounted `<WebView>` (false while modal or another card owns it). */
  isActiveWebView: () => boolean;
  onActivateWebView: (messageId: number) => void;
  /** User chose compact native `<TextView>` reading mode instead of rich HTML WebView. */
  compactMode: () => boolean;
  onToggleCompactMode: (messageId: number) => void;
  /** Outlook Light/Dark paper mode for rich HTML WebView (default `"light"`). */
  paperMode: () => EmailPaperMode;
  onTogglePaperMode: (messageId: number) => void;
  /** One-time remote image allow for this message (in addition to persistent sender whitelist). */
  imagesAllowedOnce: () => boolean;
  onAllowImagesOnce: (messageId: number) => void;
  onAlwaysAllowSenderImages: (senderEmail: string) => void;
  /** Handles `<WebView onError>` (`ERR_ACCESS_DENIED`) external link clicks. */
  onWebViewError: (e: WebViewErrorLike) => void;
  /** Opens `EmailReaderModal` fullscreen for this email. */
  onOpenFullscreen: (messageId: number) => void;
  /** Reply / Reply All / Forward composer actions. */
  onReplyEmail: (m: TimelineMessage, mode: "reply" | "reply_all" | "forward") => void;
  onCopy: (m: TimelineMessage) => void;
  onTogglePin?: (m: TimelineMessage) => void;
  onRetryMessage?: (m: TimelineMessage) => void;
  /** Account metadata map for small account badge in header. */
  accounts?: () => ReadonlyMap<number, AccountMetaBrief>;
  /** Attachment previews & actions (inline CID images are filtered out automatically). */
  resolvedMedia: () => Record<number, AttachmentMediaPayload>;
  resolvedThumbs?: () => Record<number, { dataUrl: string }>;
  onOpenGallery: (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => void;
  onOpenAttachmentFile: (att: ConversationAttachment) => void;
  onSaveAttachment: (att: ConversationAttachment) => void;
  onOpenAttachmentFolder?: (att: ConversationAttachment) => void;
}

export function EmailMessageCard(props: EmailMessageCardProps) {
  const r = props.row;
  const out = () => r().direction === "outbound";
  const meta = (): EmailMessageMeta | null => parseEmailMessageMeta(r());
  const sender = () => parseEmailSender(meta(), r().senderDisplayName);
  const fullDate = () => formatEmailFullDate(meta()?.dateHeader, r().occurredAt);
  const statusKind = () => outboundStatusKind(r());
  const accountMeta = (): AccountMetaBrief | undefined => {
    const aid = r().channelAccountId;
    return typeof aid === "number" ? props.accounts?.().get(aid) : undefined;
  };
  const accountLabel = () => {
    const acc = accountMeta();
    const lbl = (acc?.label ?? "").trim();
    if (lbl !== "") return lbl;
    const dn = (r().accountDisplayName ?? acc?.displayName ?? "").trim();
    return dn;
  };

  // Visible attachments (excluding inline CID images already embedded in HTML)
  const visibleAttachments = () => filterEmailAttachments(r().attachments, meta()?.cidMap);
  const imageAttachments = () => visibleAttachments().filter((a) => isImageAttachment(a));
  const fileAttachments = () => visibleAttachments().filter((a) => !isImageAttachment(a));

  // Cleaned legacy fallback text & snippet (quoted history trimmed for clean 1-line Gmail accordion preview)
  const cleanedPlain = () => cleanLegacyEmailText(r().textContent);
  const collapsedSnippet = () => {
    const mainOnly = splitQuotedPlainText(cleanedPlain()).main;
    const snip = cleanLegacyEmailSnippet(mainOnly || r().textContent);
    if (snip !== "") return snip;
    const subj = meta()?.subject ?? "";
    return subj !== "" ? subj : "(Không có nội dung xem trước)";
  };

  // Rich HTML vs Native TextView mode
  const isRichHtmlCapable = () => Boolean(meta()?.hasHtml && meta()?.isRichHtml);
  const hasLoadedHtml = () => props.loadedHtml() !== null;
  const wantsRichHtmlView = () =>
    isRichHtmlCapable() && props.webViewAvailable() && !props.compactMode() && hasLoadedHtml();

  const hasRemoteImages = () =>
    Boolean(meta()?.hasRemoteImages || props.loadedHtml()?.hasRemoteImages);
  const imagesAllowed = () =>
    props.imagesAllowedOnce() || isSenderImagesAllowed(sender().email);

  const sandboxedWebViewHtml = () => {
    const loaded = props.loadedHtml();
    if (!loaded) return "";
    return buildSandboxedEmailHtml(loaded.sanitizedHtml, {
      allowRemoteImages: imagesAllowed(),
      paperMode: props.paperMode(),
    });
  };

  // Split main + quoted for native <TextView> rendering (supports both simple HTML and plain text)
  const nativeBodyParts = (): { mainHtml: string; quotedHtml: string | null } => {
    const loaded = props.loadedHtml();
    if (loaded && loaded.sanitizedHtml.trim() !== "") {
      const split = splitQuotedHtml(loaded.sanitizedHtml);
      return {
        mainHtml: stripRemoteImagesForNative(sanitizeEmailHtml(split.mainHtml)),
        quotedHtml: split.quotedHtml ? stripRemoteImagesForNative(sanitizeEmailHtml(split.quotedHtml)) : null,
      };
    }
    const split = splitQuotedPlainText(cleanedPlain());
    return {
      mainHtml: plainTextToSimpleHtml(split.main || "(Không có nội dung)"),
      quotedHtml: split.quoted ? plainTextToSimpleHtml(split.quoted) : null,
    };
  };

  const authBadges = () => parseAuthSummary(meta()?.authSummary);

  const emailMetaLine = () =>
    [
      meta()?.from ? `Từ: ${meta()!.from}` : null,
      meta()?.to ? `Đến: ${meta()!.to}` : null,
    ]
      .filter(Boolean)
      .join(" · ");

  const imagePreviewSrc = (att: ConversationAttachment): string | null => {
    const thumb = props.resolvedThumbs?.()[att.id]?.dataUrl;
    if (thumb) return thumb;
    const cached = props.resolvedMedia()[att.id]?.dataUrl;
    if (cached) return cached;
    return safeMediaUrl(att.thumbnailUrl) ?? safeMediaUrl(att.remoteUrl);
  };

  return (
    <View
      testID={`msg-row-${r().id}`}
      class="w-full px-4 py-1.5"
    >
      <View
        testID={`msg-bubble-${r().id}`}
        style={{ maxWidth: 780 }}
        class={`w-full max-w-[92%] self-start overflow-hidden rounded-[14px] border transition-colors duration-150 ease-out ${
          props.isHighlighted()
            ? "border-2 border-focus bg-menu"
            : out()
              ? "border-bubble-user-edge bg-bubble-user/35"
              : "border-edge bg-menu"
        }`}
      >
        {/* ===== COLLAPSED 1-LINE ACCORDION VIEW (Gmail thread history) ===== */}
        <If when={!props.expanded()}>
          <Base
            testID={`email-collapsed-${r().id}`}
            accessibilityLabel={`Mở email từ ${sender().name}`}
            onPress={() => props.onToggleExpand(r().id)}
            class={`flex-row items-center gap-2.5 px-3.5 py-2.5 cursor-pointer hover:bg-ink/4 active:bg-ink/8 transition-colors duration-150 ease-out ${FOCUS}`}
          >
            <AvatarCircle
              size={28}
              name={sender().name}
              url={r().senderAvatarUrl ?? null}
              seed={sender().email || sender().name}
            />
            <Text class="max-w-[160px] shrink-0 truncate text-[13px] font-semibold text-ink">
              {sender().name}
            </Text>
            <If when={out()}>
              <View class="shrink-0 rounded-full border border-bubble-user-edge bg-bubble-user px-1.5 py-0.5">
                <Text class="text-[10px] font-medium text-bubble-user-ink">Đã gửi</Text>
              </View>
            </If>
            <Text
              testID={`email-collapsed-snippet-${r().id}`}
              class="min-w-0 flex-1 truncate text-[12px] text-ink-secondary"
            >
              {collapsedSnippet()}
            </Text>
            <If when={visibleAttachments().length > 0}>
              <View class="shrink-0 flex-row items-center gap-0.5">
                <Icon name="paperclip" size={12} class="tint-ink-tertiary" />
                <Text class="text-[11px] tabular-nums text-ink-tertiary">{String(visibleAttachments().length)}</Text>
              </View>
            </If>
            {/* RS #580 B1: a collapsed row keeps its delivery status + testID (failed sends must stay visible) */}
            <If when={statusKind() === "sending"}>
              <View testID={`msg-status-${r().id}`} accessibilityLabel="Đang gửi" class="shrink-0 flex-row items-center">
                <Icon name="clock" size={11} class="tint-ink-tertiary" />
              </View>
            </If>
            <If when={statusKind() === "sent"}>
              <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã gửi" class="shrink-0 flex-row items-center">
                <Icon name="check" size={13} class="tint-ink-tertiary" />
              </View>
            </If>
            <If when={statusKind() === "delivered"}>
              <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã nhận" class="shrink-0 flex-row items-center">
                <Icon name="check-check" size={14} class="tint-ink-tertiary" />
              </View>
            </If>
            <If when={statusKind() === "read"}>
              <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã xem" class="shrink-0 flex-row items-center">
                <Icon name="check-check" size={14} class="tint-tick-read" />
              </View>
            </If>
            <If when={statusKind() === "failed"}>
              <View testID={`msg-status-${r().id}`} accessibilityLabel="Gửi lỗi" class="shrink-0 flex-row items-center gap-1">
                <Icon name="circle-alert" size={12} class="tint-danger" />
                <Text class="text-[11px] font-medium text-danger">Gửi lỗi</Text>
              </View>
            </If>
            <Text class="shrink-0 text-[11px] tabular-nums text-ink-tertiary">{fullDate()}</Text>
            <Icon name="chevron-right" size={14} class="shrink-0 tint-ink-tertiary" />
          </Base>
        </If>

        {/* ===== EXPANDED ENTERPRISE EMAIL DOCUMENT CARD ===== */}
        <If when={props.expanded()}>
          <View testID={`email-card-${r().id}`}>
            {/* 2-Line Gmail-style Header */}
            <View
              testID={`msg-email-header-${r().id}`}
              class="gap-1.5 border-b border-edge px-4 py-3"
            >
              {/* Line 1: Avatar + Sender Name <email> + Account badge + Date + Right Action Cluster */}
              <View class="flex-row items-start justify-between gap-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
                  <Base
                    testID={`email-collapse-toggle-${r().id}`}
                    disabled={!props.isMultiEmailThread()}
                    accessibilityLabel={props.isMultiEmailThread() ? `Thu gọn thư từ ${sender().name}` : sender().name}
                    onPress={() => {
                      if (props.isMultiEmailThread()) props.onToggleExpand(r().id);
                    }}
                    class={`min-w-0 flex-1 flex-row items-center gap-2.5 rounded-[8px] ${props.isMultiEmailThread() ? "cursor-pointer hover:bg-ink/4" : "cursor-default"} ${FOCUS}`}
                  >
                    <AvatarCircle
                      size={34}
                      name={sender().name}
                      url={r().senderAvatarUrl ?? null}
                      seed={sender().email || sender().name}
                    />
                    <View class="min-w-0 flex-1 gap-0.5">
                      <View class="flex-row flex-wrap items-center gap-1.5">
                        <Text class="truncate text-[13px] font-semibold text-ink">{sender().name}</Text>
                        <If when={sender().email !== "" && sender().email.toLowerCase() !== sender().name.toLowerCase()}>
                          <Text class="truncate text-[12px] text-ink-secondary">{`<${sender().email}>`}</Text>
                        </If>
                        <If when={out()}>
                          <View class="shrink-0 rounded-full border border-bubble-user-edge bg-bubble-user px-1.5 py-0.5">
                            <Text class="text-[10px] font-medium text-bubble-user-ink">Đã gửi</Text>
                          </View>
                        </If>
                        <If when={accountLabel() !== ""}>
                          <View
                            testID={`email-account-badge-${r().id}`}
                            class="shrink-0 flex-row items-center gap-1 rounded-full border border-edge bg-inset px-2 py-0.5"
                          >
                            <View class={`h-1.5 w-1.5 rounded-full ${accountColorSpec(accountMeta()?.colorTag).dotClass}`} />
                            <Text class="max-w-[120px] truncate text-[10px] font-medium text-ink-secondary">
                              {accountLabel()}
                            </Text>
                          </View>
                        </If>
                      </View>
                      <If when={emailMetaLine() !== ""}>
                        <Text testID={`msg-email-meta-${r().id}`} class="truncate text-[11px] text-ink-secondary">
                          {emailMetaLine()}
                        </Text>
                      </If>
                    </View>
                  </Base>
                </View>

                {/* Right: timestamp + action buttons */}
                <View class="shrink-0 flex-row items-center gap-0.5">
                  <Text class="mr-1.5 text-[11px] tabular-nums text-ink-tertiary">{fullDate()}</Text>
                  <IconButton
                    testID={`email-reply-${r().id}`}
                    icon="reply"
                    label="Trả lời"
                    tooltip="Trả lời"
                    iconSize={15}
                    class="h-7 w-7 rounded-[7px]"
                    onPress={() => props.onReplyEmail(r(), "reply")}
                  />
                  <IconButton
                    testID={`email-reply-all-${r().id}`}
                    icon="users"
                    label="Trả lời tất cả"
                    tooltip="Trả lời tất cả"
                    iconSize={15}
                    class="h-7 w-7 rounded-[7px]"
                    onPress={() => props.onReplyEmail(r(), "reply_all")}
                  />
                  <IconButton
                    testID={`email-forward-${r().id}`}
                    icon="forward"
                    label="Chuyển tiếp"
                    tooltip="Chuyển tiếp"
                    iconSize={15}
                    class="h-7 w-7 rounded-[7px]"
                    onPress={() => props.onReplyEmail(r(), "forward")}
                  />
                  <Popover
                    open={props.moreMenuOpen()}
                    onOpenChange={(e) => props.onMoreMenuOpenChange(r().id, e.open)}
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
                      <IconButton
                        testID={`email-more-btn-${r().id}`}
                        icon="ellipsis"
                        label="Tuỳ chọn email"
                        tooltip="Thêm tuỳ chọn"
                        iconSize={15}
                        class={`h-7 w-7 rounded-[7px] ${props.moreMenuOpen() ? "bg-ink/10" : ""}`}
                        onPress={() => {}}
                      />
                    }
                  >
                    <View testID={`email-more-menu-${r().id}`} class={`min-w-[210px] ${POPUP}`}>
                      <Base
                        testID={`email-menu-fullscreen-${r().id}`}
                        accessibilityLabel="Mở toàn màn hình"
                        onPress={() => {
                          props.onMoreMenuOpenChange(r().id, false);
                          props.onOpenFullscreen(r().id);
                        }}
                        class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
                      >
                        <Icon name="maximize-2" size={14} class="tint-ink-secondary" />
                        <Text class="text-[13px] text-ink">Mở toàn màn hình</Text>
                      </Base>
                      <If when={isRichHtmlCapable()}>
                        <Base
                          testID={`email-menu-mode-${r().id}`}
                          accessibilityLabel={props.compactMode() ? "Xem HTML gốc" : "Chuyển sang chế độ đọc gọn"}
                          onPress={() => {
                            props.onMoreMenuOpenChange(r().id, false);
                            props.onToggleCompactMode(r().id);
                          }}
                          class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
                        >
                          <Icon name={props.compactMode() ? "eye" : "file-text"} size={14} class="tint-ink-secondary" />
                          <Text class="text-[13px] text-ink">
                            {props.compactMode() ? "Xem HTML gốc" : "Đọc gọn (văn bản gốc)"}
                          </Text>
                        </Base>
                      </If>
                      <If when={Boolean(meta()?.listUnsubscribe)}>
                        <Base
                          testID={`email-menu-unsubscribe-${r().id}`}
                          accessibilityLabel="Huỷ đăng ký nhận thư"
                          onPress={() => {
                            props.onMoreMenuOpenChange(r().id, false);
                            const target = meta()?.listUnsubscribe;
                            if (target) void openEmailExternalUrl(target);
                          }}
                          class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
                        >
                          <Icon name="bell-off" size={14} class="tint-warning" />
                          <Text class="text-[13px] text-ink">Huỷ đăng ký</Text>
                        </Base>
                      </If>
                      <If when={props.onTogglePin !== undefined}>
                        <Base
                          testID={`email-menu-pin-${r().id}`}
                          accessibilityLabel={props.isPinned() ? "Bỏ ghim thư" : "Ghim thư"}
                          onPress={() => {
                            props.onMoreMenuOpenChange(r().id, false);
                            props.onTogglePin?.(r());
                          }}
                          class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
                        >
                          <Icon name="pin" size={14} class={props.isPinned() ? "tint-accent-text" : "tint-ink-secondary"} />
                          <Text class="text-[13px] text-ink">{props.isPinned() ? "Bỏ ghim thư" : "Ghim thư"}</Text>
                        </Base>
                      </If>
                      <Base
                        testID={`email-menu-copy-${r().id}`}
                        accessibilityLabel="Sao chép nội dung thư"
                        onPress={() => {
                          props.onMoreMenuOpenChange(r().id, false);
                          props.onCopy(r());
                        }}
                        class={`flex-row items-center gap-2.5 ${POPUP_ITEM} ${FOCUS}`}
                      >
                        <Icon name="copy" size={14} class="tint-ink-secondary" />
                        <Text class="text-[13px] text-ink">Sao chép nội dung</Text>
                      </Base>
                    </View>
                  </Popover>
                </View>
              </View>

              {/* Line 2: Subject + CC + Chi tiết thư Popover */}
              <View class="flex-row flex-wrap items-center justify-between gap-2">
                <View class="min-w-0 flex-1 gap-0.5">
                  <If when={Boolean(meta()?.subject)}>
                    <View class="flex-row items-center gap-1.5">
                      <Icon name="mail" size={13} class="shrink-0 tint-accent-text" />
                      <Text
                        testID={`msg-email-subject-${r().id}`}
                        class="min-w-0 flex-1 text-[13px] font-semibold text-ink"
                      >
                        {meta()?.subject ?? ""}
                      </Text>
                    </View>
                  </If>
                  <If when={Boolean(meta()?.cc)}>
                    <Text testID={`msg-email-cc-${r().id}`} class="truncate text-[11px] text-ink-secondary">
                      {`CC: ${meta()?.cc ?? ""}`}
                    </Text>
                  </If>
                </View>

                <Popover
                  open={props.detailsOpen()}
                  onOpenChange={(e) => props.onDetailsOpenChange(r().id, e.open)}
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
                      testID={`email-details-btn-${r().id}`}
                      accessibilityLabel="Xem chi tiết thư"
                      selected={props.detailsOpen()}
                      class={`shrink-0 flex-row items-center gap-1 rounded-[6px] border border-edge bg-inset/70 px-2 py-1 cursor-pointer hover:bg-ink/8 active:bg-ink/12 transition-colors duration-150 ease-out ${FOCUS}`}
                    >
                      <Text class="select-none text-[11px] font-medium text-ink-secondary">Chi tiết thư</Text>
                      <Icon name="chevron-down" size={12} class="tint-ink-secondary" />
                    </Base>
                  }
                >
                  <View
                    testID={`email-details-popover-${r().id}`}
                    class={`w-[360px] max-w-full gap-2 p-3.5 ${POPUP}`}
                  >
                    <Text class="text-[12px] font-semibold text-ink">Thông tin chi tiết email</Text>
                    <View class="gap-1.5">
                      <View class="flex-row gap-2">
                        <Text class="w-[68px] shrink-0 text-[11px] font-medium text-ink-tertiary">Từ</Text>
                        <Text class="min-w-0 flex-1 text-[11px] text-ink">
                          {meta()?.from || `${sender().name}${sender().email ? ` <${sender().email}>` : ""}`}
                        </Text>
                      </View>
                      <If when={Boolean(meta()?.to)}>
                        <View class="flex-row gap-2">
                          <Text class="w-[68px] shrink-0 text-[11px] font-medium text-ink-tertiary">Đến</Text>
                          <Text class="min-w-0 flex-1 text-[11px] text-ink">{meta()?.to ?? ""}</Text>
                        </View>
                      </If>
                      <If when={Boolean(meta()?.cc)}>
                        <View class="flex-row gap-2">
                          <Text class="w-[68px] shrink-0 text-[11px] font-medium text-ink-tertiary">CC</Text>
                          <Text class="min-w-0 flex-1 text-[11px] text-ink">{meta()?.cc ?? ""}</Text>
                        </View>
                      </If>
                      <If when={Boolean(meta()?.replyTo)}>
                        <View class="flex-row gap-2">
                          <Text class="w-[68px] shrink-0 text-[11px] font-medium text-ink-tertiary">Reply-To</Text>
                          <Text class="min-w-0 flex-1 text-[11px] text-ink">{meta()?.replyTo ?? ""}</Text>
                        </View>
                      </If>
                      <View class="flex-row gap-2">
                        <Text class="w-[68px] shrink-0 text-[11px] font-medium text-ink-tertiary">Thời gian</Text>
                        <Text class="min-w-0 flex-1 text-[11px] tabular-nums text-ink">{fullDate()}</Text>
                      </View>
                    </View>
                    <If when={authBadges().length > 0}>
                      <View class="mt-1 border-t border-edge pt-2">
                        <Text class="mb-1.5 text-[11px] font-medium text-ink-tertiary">Xác thực máy chủ gửi</Text>
                        <View class="flex-row flex-wrap gap-1.5">
                          <Each of={authBadges()} key={(b) => b.protocol}>
                            {(b) => (
                              <View
                                testID={`email-auth-${b().protocol.toLowerCase()}-${r().id}`}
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
                                  class={
                                    b().status === "pass"
                                      ? "tint-success"
                                      : b().status === "fail"
                                        ? "tint-danger"
                                        : "tint-warning"
                                  }
                                />
                                <Text
                                  class={`text-[10px] font-semibold ${
                                    b().status === "pass"
                                      ? "text-success"
                                      : b().status === "fail"
                                        ? "text-danger"
                                        : "text-warning"
                                  }`}
                                >
                                  {b().label}
                                </Text>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </If>
                  </View>
                </Popover>
              </View>
            </View>

            {/* ===== HYBRID SMART RENDERER BODY ===== */}
            <View class="px-4 py-3">
              {/* Branch A: Rich HTML Email via sandboxed <WebView> */}
              <If when={wantsRichHtmlView()}>
                <View class="gap-2">
                  {/* Proton-style remote image privacy banner */}
                  <If when={hasRemoteImages() && !imagesAllowed()}>
                    <View
                      testID={`email-privacy-banner-${r().id}`}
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
                          testID={`email-show-images-${r().id}`}
                          accessibilityLabel="Hiển thị ảnh trong email này"
                          onPress={() => props.onAllowImagesOnce(r().id)}
                          class={`rounded-[7px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 active:bg-ink/10 ${FOCUS}`}
                        >
                          <Text class="text-[11px] font-semibold text-ink">Hiển thị ảnh</Text>
                        </Base>
                        <If when={sender().email !== ""}>
                          <Base
                            testID={`email-always-images-${r().id}`}
                            accessibilityLabel={`Luôn hiện ảnh từ ${sender().email}`}
                            onPress={() => props.onAlwaysAllowSenderImages(sender().email)}
                            class={`rounded-[7px] bg-accent px-2.5 py-1 cursor-pointer hover:bg-accent/90 active:bg-accent/80 ${FOCUS}`}
                          >
                            <Text class="text-[11px] font-semibold text-accent-ink">
                              Luôn hiện từ người gửi này
                            </Text>
                          </Base>
                        </If>
                      </View>
                    </View>
                  </If>

                  {/* Slim Rich-HTML Toolbar: Outlook Paper Light/Dark + Fullscreen + Compact */}
                  <View
                    testID={`email-rich-toolbar-${r().id}`}
                    class="flex-row items-center justify-between gap-2 rounded-[8px] border border-edge bg-inset/60 px-2.5 py-1"
                  >
                    <Text class="text-[11px] font-medium text-ink-tertiary">
                      {props.paperMode() === "dark" ? "HTML gốc · Giấy tối" : "HTML gốc · Giấy sáng"}
                    </Text>
                    <View class="flex-row items-center gap-1">
                      <Base
                        testID={`email-paper-toggle-${r().id}`}
                        accessibilityLabel={props.paperMode() === "dark" ? "Chuyển sang nền giấy sáng" : "Chuyển sang nền giấy tối"}
                        tooltip={
                          <Tooltip
                            text={props.paperMode() === "dark" ? "Đổi sang nền giấy sáng" : "Đổi sang nền giấy tối"}
                            placement="top"
                            delay={250}
                          />
                        }
                        onPress={() => props.onTogglePaperMode(r().id)}
                        class={`flex-row items-center gap-1 rounded-[6px] px-2 py-0.5 cursor-pointer hover:bg-ink/8 ${FOCUS}`}
                      >
                        <Icon name="eye" size={12} class="tint-ink-secondary" />
                        <Text class="text-[11px] font-medium text-ink-secondary">
                          {props.paperMode() === "dark" ? "Nền sáng" : "Nền tối"}
                        </Text>
                      </Base>
                      <Base
                        testID={`email-fullscreen-btn-${r().id}`}
                        accessibilityLabel="Mở email toàn màn hình"
                        tooltip={<Tooltip text="Mở toàn màn hình" placement="top" delay={250} />}
                        onPress={() => props.onOpenFullscreen(r().id)}
                        class={`flex-row items-center gap-1 rounded-[6px] px-2 py-0.5 cursor-pointer hover:bg-ink/8 ${FOCUS}`}
                      >
                        <Icon name="maximize-2" size={12} class="tint-ink-secondary" />
                        <Text class="text-[11px] font-medium text-ink-secondary">Toàn màn hình</Text>
                      </Base>
                      <Base
                        testID={`email-mode-toggle-${r().id}`}
                        accessibilityLabel="Chuyển sang chế độ đọc gọn"
                        tooltip={<Tooltip text="Đọc gọn không tải WebKit" placement="top" delay={250} />}
                        onPress={() => props.onToggleCompactMode(r().id)}
                        class={`flex-row items-center gap-1 rounded-[6px] px-2 py-0.5 cursor-pointer hover:bg-ink/8 ${FOCUS}`}
                      >
                        <Icon name="file-text" size={12} class="tint-ink-secondary" />
                        <Text class="text-[11px] font-medium text-ink-secondary">Đọc gọn</Text>
                      </Base>
                    </View>
                  </View>

                  {/* Single Active WebView Invariant: mount ONLY when this message owns the active slot */}
                  <If when={props.isActiveWebView()}>
                    <WebView
                      testID={`email-webview-${r().id}`}
                      html={sandboxedWebViewHtml()}
                      incognito
                      javaScriptEnabled={false}
                      allowNavigation={[]}
                      scrollable
                      style={{ height: 350 }}
                      class="w-full overflow-hidden rounded-[10px] border border-edge"
                      onError={(e) => props.onWebViewError(e)}
                    />
                  </If>

                  <If when={!props.isActiveWebView()}>
                    <View class="gap-2 rounded-[10px] border border-edge bg-inset/40 p-3">
                      <TextView
                        testID={`email-textview-standby-${r().id}`}
                        selectable
                        html={nativeBodyParts().mainHtml}
                        links="report"
                        onLinkPress={({ url }) => {
                          void openEmailExternalUrl(url);
                        }}
                        class="text-[13px] leading-[1.5] text-ink"
                        classes={{
                          link: "text-accent-text underline cursor-pointer",
                          blockquote: "border-l-2 border-edge pl-3 text-ink-secondary",
                        }}
                      />
                      <Base
                        testID={`email-activate-webview-${r().id}`}
                        accessibilityLabel="Hiển thị HTML đầy đủ cho thư này"
                        onPress={() => props.onActivateWebView(r().id)}
                        class={`self-start flex-row items-center gap-1.5 rounded-[8px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                      >
                        <Icon name="eye" size={13} class="tint-accent-text" />
                        <Text class="text-[12px] font-medium text-accent-text">Hiển thị HTML đầy đủ</Text>
                      </Base>
                    </View>
                  </If>
                </View>
              </If>

              {/* Branch B: Native <TextView> (B2B plain text, simple HTML, compact mode, or WebView unavailable) */}
              <If when={!wantsRichHtmlView()}>
                <View class="gap-2">
                  <If when={isRichHtmlCapable() && props.compactMode()}>
                    <View class="flex-row items-center justify-between gap-2 rounded-[8px] border border-edge bg-inset/60 px-2.5 py-1">
                      <Text class="text-[11px] font-medium text-ink-tertiary">Đang xem chế độ Đọc gọn</Text>
                      <View class="flex-row items-center gap-1">
                        <Base
                          testID={`email-mode-toggle-${r().id}`}
                          accessibilityLabel="Xem HTML gốc"
                          onPress={() => props.onToggleCompactMode(r().id)}
                          class={`flex-row items-center gap-1 rounded-[6px] px-2 py-0.5 cursor-pointer hover:bg-ink/8 ${FOCUS}`}
                        >
                          <Icon name="eye" size={12} class="tint-accent-text" />
                          <Text class="text-[11px] font-medium text-accent-text">Xem HTML gốc</Text>
                        </Base>
                        <Base
                          testID={`email-fullscreen-btn-${r().id}`}
                          accessibilityLabel="Mở email toàn màn hình"
                          onPress={() => props.onOpenFullscreen(r().id)}
                          class={`flex-row items-center gap-1 rounded-[6px] px-2 py-0.5 cursor-pointer hover:bg-ink/8 ${FOCUS}`}
                        >
                          <Icon name="maximize-2" size={12} class="tint-ink-secondary" />
                          <Text class="text-[11px] font-medium text-ink-secondary">Toàn màn hình</Text>
                        </Base>
                      </View>
                    </View>
                  </If>

                  <TextView
                    testID={`email-textview-${r().id}`}
                    selectable
                    html={nativeBodyParts().mainHtml}
                    links="report"
                    onLinkPress={({ url }) => {
                      void openEmailExternalUrl(url);
                    }}
                    class="text-[13px] leading-[1.55] text-ink"
                    classes={{
                      link: "text-accent-text underline cursor-pointer",
                      blockquote: "border-l-2 border-edge pl-3 text-ink-secondary",
                      code: "rounded-[6px] bg-inset px-1.5 py-0.5 text-[12px] text-ink",
                    }}
                  />

                  {/* Quoted Text Trimming (`•••`) */}
                  <If when={nativeBodyParts().quotedHtml !== null}>
                    <View class="gap-1.5 pt-1">
                      <Base
                        testID={`email-quote-toggle-${r().id}`}
                        accessibilityLabel={props.quoteExpanded() ? "Ẩn nội dung trích dẫn" : "Hiện nội dung trích dẫn"}
                        tooltip={
                          <Tooltip
                            text={props.quoteExpanded() ? "Ẩn nội dung trích dẫn" : "Hiện nội dung trích dẫn"}
                            placement="right"
                            delay={200}
                          />
                        }
                        onPress={() => props.onToggleQuote(r().id)}
                        class={`h-6 w-9 self-start items-center justify-center rounded-full border border-edge bg-inset cursor-pointer hover:bg-ink/10 active:bg-ink/14 transition-colors duration-150 ease-out ${FOCUS}`}
                      >
                        <Icon name="ellipsis" size={14} class="tint-ink-secondary" />
                      </Base>
                      <If when={props.quoteExpanded()}>
                        <View
                          testID={`email-quote-body-${r().id}`}
                          class="rounded-[8px] border-l-2 border-edge bg-inset/45 px-3 py-2"
                        >
                          <TextView
                            selectable
                            html={nativeBodyParts().quotedHtml ?? ""}
                            links="report"
                            onLinkPress={({ url }) => {
                              void openEmailExternalUrl(url);
                            }}
                            class="text-[12px] leading-[1.5] text-ink-secondary"
                            classes={{
                              link: "text-accent-text underline cursor-pointer",
                            }}
                          />
                        </View>
                      </If>
                    </View>
                  </If>
                </View>
              </If>

              {/* ===== NON-INLINE ATTACHMENTS GRID ===== */}
              <If when={visibleAttachments().length > 0}>
                <View testID={`email-attachments-${r().id}`} class="mt-3 gap-2 border-t border-edge pt-2.5">
                  <View class="flex-row items-center gap-1.5">
                    <Icon name="paperclip" size={12} class="tint-ink-tertiary" />
                    <Text class="text-[11px] font-medium text-ink-secondary">
                      {`${visibleAttachments().length} tệp đính kèm`}
                    </Text>
                  </View>

                  <If when={imageAttachments().length > 0}>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={imageAttachments()} key={(a) => String(a.id)}>
                        {(att) => {
                          const src = () => imagePreviewSrc(att());
                          return (
                            <Base
                              testID={`msg-img-${att().id}`}
                              accessibilityLabel={att().fileName || "Xem ảnh đính kèm"}
                              onPress={() =>
                                props.onOpenGallery(
                                  r().id,
                                  att(),
                                  src() ?? "",
                                  props.resolvedMedia()[att().id]?.localPath ?? att().localPath ?? null,
                                )
                              }
                              class={`overflow-hidden rounded-[10px] border border-edge bg-inset cursor-pointer hover:border-hairline ${FOCUS}`}
                            >
                              <If when={src() !== null}>
                                <Image
                                  src={src() ?? ""}
                                  style={{ width: 120, height: 84, objectFit: "cover" }}
                                />
                              </If>
                              <If when={src() === null}>
                                <View style={{ width: 120, height: 84 }} class="items-center justify-center gap-1">
                                  <Icon name="image" size={16} class="tint-ink-tertiary" />
                                  <Text class="max-w-[104px] truncate text-[10px] text-ink-secondary">
                                    {att().fileName || "Ảnh"}
                                  </Text>
                                </View>
                              </If>
                            </Base>
                          );
                        }}
                      </Each>
                    </View>
                  </If>

                  <If when={fileAttachments().length > 0}>
                    <View class="flex-row flex-wrap gap-2">
                      <Each of={fileAttachments()} key={(a) => String(a.id)}>
                        {(att) => (
                          <View
                            testID={`msg-file-${att().id}`}
                            class="min-w-[220px] max-w-[340px] flex-1 flex-row items-center gap-1.5 rounded-[10px] border border-edge bg-inset px-2.5 py-2"
                          >
                            <Base
                              testID={`msg-file-body-${att().id}`}
                              accessibilityLabel={`Mở tệp ${att().fileName || "đính kèm"}`}
                              onPress={() => props.onOpenAttachmentFile(att())}
                              class={`min-w-0 flex-1 flex-row items-center gap-2 rounded-[6px] cursor-pointer hover:bg-ink/6 ${FOCUS}`}
                            >
                              <Icon name="file-text" size={15} class="shrink-0 tint-ink-secondary" />
                              <View class="min-w-0 flex-1">
                                <Text class="truncate text-xs font-medium text-ink">
                                  {att().fileName || "Tệp đính kèm"}
                                </Text>
                                <If when={typeof att().sizeBytes === "number" && (att().sizeBytes ?? 0) > 0}>
                                  <Text class="text-[11px] tabular-nums text-ink-secondary">
                                    {formatBytes(att().sizeBytes ?? 0)}
                                  </Text>
                                </If>
                              </View>
                            </Base>
                            <View class="shrink-0 flex-row items-center gap-0.5">
                              <IconButton
                                testID={`msg-file-open-${att().id}`}
                                icon="external-link"
                                label="Mở tệp"
                                tooltip="Mở tệp"
                                iconSize={13}
                                class="h-6 w-6 rounded-[6px]"
                                onPress={() => props.onOpenAttachmentFile(att())}
                              />
                              <If when={props.onOpenAttachmentFolder !== undefined}>
                                <IconButton
                                  testID={`msg-file-folder-${att().id}`}
                                  icon="folder-open"
                                  label="Mở thư mục chứa tệp"
                                  tooltip="Mở thư mục chứa tệp"
                                  iconSize={13}
                                  class="h-6 w-6 rounded-[6px]"
                                  onPress={() => props.onOpenAttachmentFolder?.(att())}
                                />
                              </If>
                              <IconButton
                                testID={`msg-file-save-${att().id}`}
                                icon="download"
                                label="Lưu tệp về máy"
                                tooltip="Lưu tệp về máy"
                                iconSize={13}
                                class="h-6 w-6 rounded-[6px]"
                                onPress={() => props.onSaveAttachment(att())}
                              />
                            </View>
                          </View>
                        )}
                      </Each>
                    </View>
                  </If>
                </View>
              </If>
            </View>

            {/* ===== FOOTER: Quick Reply / Reply All / Forward (on last email) + Status ===== */}
            <View class="flex-row flex-wrap items-center justify-between gap-2 border-t border-edge/70 bg-inset/30 px-4 py-2">
              <If when={props.isLastEmail()}>
                <View testID={`email-footer-actions-${r().id}`} class="flex-row flex-wrap items-center gap-1.5">
                  <Base
                    testID={`email-footer-reply-${r().id}`}
                    accessibilityLabel="Trả lời email này"
                    onPress={() => props.onReplyEmail(r(), "reply")}
                    class={`flex-row items-center gap-1.5 rounded-[8px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 active:bg-ink/10 ${FOCUS}`}
                  >
                    <Icon name="reply" size={13} class="tint-ink-secondary" />
                    <Text class="text-[12px] font-medium text-ink">Trả lời</Text>
                  </Base>
                  <Base
                    testID={`email-footer-reply-all-${r().id}`}
                    accessibilityLabel="Trả lời tất cả người nhận"
                    onPress={() => props.onReplyEmail(r(), "reply_all")}
                    class={`flex-row items-center gap-1.5 rounded-[8px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 active:bg-ink/10 ${FOCUS}`}
                  >
                    <Icon name="users" size={13} class="tint-ink-secondary" />
                    <Text class="text-[12px] font-medium text-ink">Trả lời tất cả</Text>
                  </Base>
                  <Base
                    testID={`email-footer-forward-${r().id}`}
                    accessibilityLabel="Chuyển tiếp email này"
                    onPress={() => props.onReplyEmail(r(), "forward")}
                    class={`flex-row items-center gap-1.5 rounded-[8px] border border-edge bg-menu px-2.5 py-1 cursor-pointer hover:bg-ink/6 active:bg-ink/10 ${FOCUS}`}
                  >
                    <Icon name="forward" size={13} class="tint-ink-secondary" />
                    <Text class="text-[12px] font-medium text-ink">Chuyển tiếp</Text>
                  </Base>
                </View>
              </If>
              <If when={!props.isLastEmail()}>
                <View />
              </If>

              <View class="flex-row items-center gap-1.5">
                <If when={props.showChannelChip?.() === true}>
                  <ChannelBadge
                    channel="email"
                    size="xs"
                    testID={`msg-channel-badge-${r().id}`}
                  />
                </If>
                <If when={props.isPinned()}>
                  <Text testID={`msg-pinned-tag-${r().id}`} class="text-[11px] font-medium text-ink">
                    Đã ghim
                  </Text>
                </If>
                <If when={statusKind() === "sending"}>
                  <View testID={`msg-status-${r().id}`} class="flex-row items-center gap-1">
                    <Icon name="clock" size={11} class="tint-ink-tertiary" />
                    <Text class="text-[11px] text-ink-tertiary">Đang gửi…</Text>
                  </View>
                </If>
                <If when={statusKind() === "sent"}>
                  <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã gửi" class="flex-row items-center">
                    <Icon name="check" size={13} class="tint-ink-tertiary" />
                  </View>
                </If>
                <If when={statusKind() === "delivered"}>
                  <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã nhận" class="flex-row items-center">
                    <Icon name="check-check" size={14} class="tint-ink-tertiary" />
                  </View>
                </If>
                <If when={statusKind() === "read"}>
                  <View testID={`msg-status-${r().id}`} accessibilityLabel="Đã xem" class="flex-row items-center">
                    <Icon name="check-check" size={14} class="tint-tick-read" />
                  </View>
                </If>
                <If when={statusKind() === "failed"}>
                  <View
                    testID={`msg-status-${r().id}`}
                    tooltip={<Tooltip text={localizeSendError(r().errorMessage) ?? "Gửi lỗi"} placement="top" />}
                    class="flex-row items-center gap-1"
                  >
                    <Icon name="circle-alert" size={12} class="tint-danger" />
                    <Text class="text-[11px] font-medium text-danger">Gửi lỗi</Text>
                    <If when={props.onRetryMessage !== undefined}>
                      <Base
                        testID={`msg-status-retry-${r().id}`}
                        accessibilityLabel="Thử lại"
                        onPress={() => props.onRetryMessage?.(r())}
                        class={`rounded-[6px] px-1.5 py-0.5 cursor-pointer ${PRESS} ${FOCUS}`}
                      >
                        <Text class="text-[11px] font-medium text-danger underline">Thử lại</Text>
                      </Base>
                    </If>
                  </View>
                </If>
              </View>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
