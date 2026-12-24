import { cleanup, Clipboard, computed, effect, List, reduceMotion, Scroll, signal, Text, View, WebView, type InputRef, type ListRef, type PasteEvent } from "nsh";
import { Button as Base, Popover } from "nsh/base";
import { ConversationActions, ConversationNetwork, Conversations, Facebook, Templates, Zalo, type ZaloGroupHistorySyncResult } from "../stores/coreBridge";
import { CoreError } from "../stores/coreError";
import { route } from "../stores/nav";
import { inboxUnreadTotal } from "../stores/uiPrefs";
import { Badge, Button, EmptyState, ErrorState, FOCUS, Icon, IconButton, Input, LoadingState, POPUP, POPUP_FROM, POPUP_ITEM, POPUP_MOTION, BLUR_FLOAT, PRESS, PRESS_SCALE, ROW, Tooltip, type IconName } from "../ui";
import { bodyOf, inboxPreviewText, inboxTimeLabel, isRecalledMessage, mergeMessages, parseTimestampMs, type ConversationAttachment, type ConversationReactionGroup, type TimelineMessage } from "../stores/format";
import { configuredChannels, EMPTY_COUNTS, inboxQuery, isFiltered, toggleTwoLevelAccount, toggleTwoLevelPlatform, visibleChannels, type DirectChatAccount, type InboxCounts, type InboxTab } from "../stores/inboxFilter";
import { inboxAccountUnreadCounts, type InboxRow } from "../stores/inboxPage";
import { loadInboxChannels, sessionAccountIds, sessionAllPlatforms, sessionChannels, sessionTab, setInboxChannels } from "../stores/inboxFilterSession";
import { type FilterableChannelId } from "../stores/channelRegistry";
import {
  accountByIdMap,
  accountColorSpec,
  accountNickname,
  applyAccountStatusChangedEvent,
  channelAccountCounts,
  loadManagedAccounts,
  managedAccounts,
  sortAccountsByChannelGroup,
} from "../stores/accounts";
import { ChannelCorner, InboxChannelChip, InboxChannelFilter, InboxStatusTabs, type AccountFilterOption } from "../components/conversation/InboxFilterBar";
import { rememberConversationMute } from "../stores/shellSettings";
import { batchPin, batchRead, setMuted, setPinned } from "../stores/convListClient";
import { coreDataDir, startCore, type Page } from "../stores/core";
import { subscribeCoreEvents } from "../stores/coreEventSource";
import { recoverZaloWorkerOnScreenOpen, zaloWorkerNotice, zaloWorkerPermanent, zaloWorkerState } from "../stores/zaloWorker";
import { GapError, openAttachmentFile, openAttachmentFolder, realDeps, saveAttachmentAs, type DownloadedAttachment } from "../stores/gapShims";
import {
  createMediaLoadController,
  attachmentVideoFile,
  createThumbnailController,
  downloadTelegramMedia,
  downloadWhatsappMedia,
  isTelegramMediaChannel,
  realMediaDeps,
  streamTelegramVideo,
  TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES,
  type ThumbnailImage,
  dataUrlToBlobUrl,
  MAX_GALLERY_RESOLVED_MEDIA,
  MAX_RESOLVED_MEDIA,
  revokeMediaUrl,
  whatsappMediaError,
  type DropEventLike,
} from "../stores/mediaSpool";
import { pager } from "../stores/paged";
import {
  activeChannelsForFilterKeys,
  canFilterConversationChannels,
  canFilterConversationTargets,
  countNewInboundMessages,
  evaluateStickyReplyMismatch,
  formatUnreadBelow,
  SCROLL_BOTTOM_THRESHOLD,
  collectGalleryImages,
  evaluateFacebookWindow,
  filterMessagesByTargetKeys,
  findDisplayRowIndexForMessageId,
  findSlashToken,
  findThreadMatches,
  chatSubline,
  resolveIdentityId,
  groupTimelineDisplayRows,
  isAllFilterKeysActive,
  isFilterKeyEnabled,
  isGroupConversation,
  inboxChannelsChanged,
  inboxProfileChanged,
  isImageAttachment,
  itemConversationIds,
  newsletterConversationId,
  mergePinnedMessages,
  normalizeChannelKey,
  reconcileActiveFilterKeys,
  lastMessageChannel,
  extractThreadEmailSubject,
  formatReplySubject,
  isEmailThreadConversation,
  resolveInboxRowAccountPill,
  replaceSlashToken,
  resolveTargetFilterOptions,
  safeMediaUrl,
  resolveComposerTargetForActiveKeys,
  resolveFacebookLastInboundAt,
  resolveMessageChannel,
  stepMatchIndex,
  toggleActiveFilterKey,
  validateFacebookOutbound,
  type AttachmentMediaPayload,
  type ComposerAttachmentItem,
  type GalleryImageItem,
  type GroupMemberDetail,
  type InboxItem,
  type InboxReplyTarget,
  type PinnedMessage,
  type QuickTemplate,
  type SlashToken,
  type StagedAttachment,
  type TimelineDisplayRow,
  type ZaloStickerRef,
  stickyDateSeparatorIndices,
} from "../stores/conversationAdv";
import { createRefreshCoalescer } from "../stores/refreshCoalescer";
import { formatEmoticons } from "../stores/emoticons";
import { applyInboxDelta, findInboxRow } from "../stores/inboxRealtime";
import { extractMessageLinkCard } from "../stores/linkParser";
import { LeadLinkActions, type LeadLinkChange, type LeadLinkRequest } from "../components/conversation/LeadLinkDialogs";
import {
  Facebook24hPolicyBanner,
  InThreadSearchBar,
  PinnedMessageBanner,
} from "../components/conversation/ThreadPanels";
import {
  QuickTemplateManagerModal,
  QuickTemplatesPicker,
} from "../components/conversation/QuickTemplatesPanel";
import { ChannelBadgeRow, ChannelViewFilter } from "../components/conversation/ChannelBadge";
import { EmailMessageCard } from "../components/conversation/EmailMessageCard";
import { EmailReaderModal } from "../components/conversation/EmailReaderModal";
import { EmailLinkConfirm } from "../components/conversation/EmailLinkConfirm";
import { MessageBubble } from "../components/conversation/MessageBubble";
import { ConversationAvatar } from "../components/conversation/ConversationAvatar";
import { ConversationInfoDrawer, INFO_DRAWER_WIDTH } from "../components/conversation/ConversationInfoDrawer";
import { hasEnterpriseEmailMeta, parseEmailMessageMeta, validateCcList } from "../stores/emailAccounts";
import {
  allowImageSender,
  buildReplyAllCc,
  cleanLegacyEmailSnippet,
  extractWebViewDeniedUrl,
  loadAllowedImageSenders,
  loadEmailHtmlSpool,
  openEmailExternalUrl,
  type EmailLoadedHtml,
  type EmailPaperMode,
  type WebViewErrorLike,
} from "../stores/emailReader";
import { ComposerBox } from "../components/conversation/ComposerBox";
import { EmojiStickerPopover } from "../components/conversation/EmojiStickerPopover";
import { ImageGalleryModal } from "../components/conversation/ImageGalleryModal";
import { VideoViewerModal, type VideoViewerItem, type VideoViewerStatus } from "../components/conversation/VideoViewerModal";
import { isWhatsappMediaAttachment, isWhatsappMediaUrl, videoMetaOf } from "../stores/videoAttachment";
import { ChatWallpaper } from "../components/conversation/ChatWallpaper";
import { ForwardConversationDialog } from "../components/conversation/ForwardConversationDialog";
import { ForwardEmailDialog } from "../components/conversation/ForwardEmailDialog";
import { GroupMembersModal } from "../components/conversation/GroupMembersModal";
import {
  GroupMemberProfileModal,
  type GroupMemberProfileTarget,
} from "../components/conversation/GroupMemberProfileModal";
import {
  DeleteConversationModal,
  RecallMessageModal,
} from "../components/conversation/DeleteConversationModal";
import { NewChatDialog } from "./NewChatDialog";
import { activeMentionQuery, applyMention, mentionsFor } from "../stores/mentions";
import { dismiss, notify, report } from "../stores/toast";

type Message = TimelineMessage;
interface TimelinePage { items: Message[]; nextCursor?: unknown | null; nextBefore?: unknown | null }

/** Width of the inbox column, and the narrowest chat that still reads as a conversation. */
const INBOX_WIDTH = 320;
const MIN_CHAT_WIDTH = 360;

const KEPT = "Nội dung vẫn được giữ";
const SEND_SAYS = {
  unavailable: `Chưa gửi được: kênh chưa đăng nhập hoặc chưa bật. ${KEPT}, thử lại sau khi kết nối kênh.`,
  not_found: `Chưa gửi được: tài khoản kênh này không còn nữa. ${KEPT}.`,
  invalid_request: `Chưa gửi được: kênh này chưa được hỗ trợ hoặc nội dung chưa hợp lệ. ${KEPT}.`,
  capability_denied: `Chưa gửi được: tài khoản này chưa được cấp quyền gửi tin. ${KEPT}; kiểm tra quyền của gói/tài khoản rồi gửi lại.`,
  account_disconnected: `Chưa gửi được: tài khoản kênh đã mất kết nối. ${KEPT}; vào Cài đặt kết nối lại kênh rồi gửi lại.`,
  stage_expired: `Chưa gửi được: tệp đính kèm đã hết hạn lưu tạm. ${KEPT}; bỏ tệp ra và đính kèm lại.`,
  stage_already_claimed: `Chưa gửi được: tệp đính kèm này đã được dùng cho một tin khác. ${KEPT}; đính kèm lại tệp rồi gửi.`,
  file_too_large: `Chưa gửi được: tệp đính kèm vượt dung lượng cho phép của kênh. ${KEPT}; bỏ hoặc nén tệp rồi gửi lại.`,
  unsupported_media: `Chưa gửi được: kênh không hỗ trợ định dạng tệp này. ${KEPT}; đổi sang tệp khác rồi gửi lại.`,
  provider_auth: `Chưa gửi được: kênh từ chối phiên đăng nhập. ${KEPT}; đăng nhập lại kênh trong Cài đặt rồi gửi lại.`,
  provider_rate_limited: `Chưa gửi được: kênh đang giới hạn tốc độ gửi. ${KEPT}; đợi một lát rồi bấm Thử lại.`,
  provider_failure: `Chưa gửi được: kênh báo lỗi khi nhận tin. ${KEPT}; bấm Thử lại sau ít phút.`,
  delivery_unknown: `Chưa rõ tin đã tới người nhận hay chưa. ${KEPT}; xem lại cuộc trò chuyện trước khi gửi lại để tránh gửi trùng.`,
  invalid_mention_range: `Chưa gửi được: vị trí @nhắc tên không còn khớp với nội dung. ${KEPT}; chọn lại tên từ gợi ý rồi gửi.`,
  mention_participant_not_found: `Chưa gửi được: người được @nhắc không còn trong nhóm. ${KEPT}; xoá @tên đó hoặc chọn người khác.`,
  mention_direct_conversation_unsupported: `Chưa gửi được: chỉ nhóm mới @nhắc tên được. ${KEPT}; xoá @tên rồi gửi lại.`,
};

export { MAX_RESOLVED_MEDIA };

/**
 * Conversations: the inbox (cursor paged in the core) on the left, the chosen timeline on the right.
 * Full v2 parity on OpenMausBot design language: ChannelBadge in 3 places, inline media + lightbox,
 * 22px floating composer with OS file picker/clipboard/emoji/stickers/quick templates, and full
 * message & thread actions (reply, react, pin, forward, recall, copy, group members, sync, delete).
 */
export function ConversationScreen() {
  const current = signal<InboxItem | null>(null);
  const selectedTargetId = signal<number | null>(null);
  const activeChannelsPerKey = new Map<string, string[]>();
  const activeChannels = signal<string[]>([]);
  const messages = signal<Message[]>([]);
  const timelineReady = signal(false);
  /** The chat list sits at (or within 96px of) its end: new messages follow it; otherwise they only raise the badge. */
  const isAtBottom = signal(true);
  const unreadBelowCount = signal(0);
  const timelineFailed = signal(false);
  const inboxFailed = signal(false);
  const draft = signal("");
  const emailSubject = signal("");
  const emailCc = signal("");
  const emailSubjectDirty = signal(false);
  const sending = signal(false);
  // RS #488 + #570: the filters are remembered for the session (module-level signals), so leaving and re-entering keeps them.
  const tab = sessionTab;
  const channels = sessionChannels;
  const accountIds = sessionAccountIds;
  const allPlatforms = sessionAllPlatforms;
  const tabMoreOpen = signal(false);
  const channelMenuOpen = signal(false);
  /** RS #488: exact totals for the tab badges and the channel menu (the loaded page only holds 50 rows). */
  const counts = signal<InboxCounts>(EMPTY_COUNTS);
  /**
   * RS #510 + #570: the same totals narrowed to the chosen platforms/accounts. `forKey` names the
   * selection they were counted for: after a change the old numbers are never shown for the new selection.
   */
  const filteredCounts = signal<{ forKey: string; counts: InboxCounts } | null>(null);
  const effectiveAccountIds = computed((): readonly number[] => (allPlatforms() ? [] : accountIds()));
  const channelsKey = () => `${effectiveChannels().join(",")}|${effectiveAccountIds().join(",")}`;
  const hasScopeFilter = () => effectiveChannels().length > 0 || effectiveAccountIds().length > 0;
  const tabCounts = (): InboxCounts | null => {
    if (!hasScopeFilter()) return counts();
    const f = filteredCounts();
    return f !== null && f.forKey === channelsKey() ? f.counts : null;
  };
  /** RS #570: screen-level computed account metadata & channel counts (0 per-row signals inside `<List>`). */
  const accountMetaMap = computed(() => accountByIdMap(managedAccounts()));
  const accountCountsByChannel = computed(() => channelAccountCounts(managedAccounts()));
  // The tab badges follow the platforms; the sidebar badge (`inboxUnreadTotal`) and the platform list below never do.
  const unreadTotal = () => tabCounts()?.unread ?? 0;
  const waitingTotal = () => tabCounts()?.waiting ?? 0;
  const channelUnread = () => counts().byChannel;
  /** Channels with an account set up (direct-chat account, Facebook page, SMTP account), connected or not. */
  const configured = signal<ReadonlySet<string>>(new Set());
  const search = signal("");
  const newChat = signal(false);

  // Pinned messages
  const pins = signal<PinnedMessage[]>([]);
  const activePinIndex = signal(0);
  const highlightedMessageId = signal<number | null>(null);

  // In-thread search
  const threadSearchOpen = signal(false);
  const threadSearchQuery = signal("");
  const threadMatchIndex = signal(0);

  // Quick reply templates
  const quickTemplates = signal<QuickTemplate[]>([]);
  const quickPickerOpen = signal(false);
  const quickPickerQuery = signal("");
  const quickPickerSlashDriven = signal(false);
  const activeSlashToken = signal<SlashToken | null>(null);
  const quickManagerOpen = signal(false);

  // Facebook 24h policy
  const fbNow = signal(Date.now());
  const fbSelectedTag = signal<string | null>(null);

  // Composer: reply, staged attachments, emoji/sticker popover
  const replyingTo = signal<Message | null>(null);
  // `@mention` in groups: the members of the open group (loaded on the first `@`) and the ones picked for this draft.
  const mentionMembers = signal<GroupMemberDetail[]>([]);
  const pickedMentions = signal<GroupMemberDetail[]>([]);
  let mentionMembersFor: number | null = null;
  const attachments = signal<ComposerAttachmentItem[]>([]);
  const pickingFiles = signal(false);
  const emojiPickerOpen = signal(false);
  // Single active message reaction picker across the entire timeline (`RS-V4 #391`).
  const activeReactionMessageId = signal<number | null>(null);

  // RS #580: Enterprise Email Reader state — ALL owned outside `<List>` (0 per-row signals, max 1 `<WebView>` mounted).
  const webViewAvailable = signal(false);
  const emailExpandedMap = signal<Record<number, boolean>>({});
  const emailQuoteExpandedIds = signal<ReadonlySet<number>>(new Set());
  const emailDetailsPopoverId = signal<number | null>(null);
  const emailMoreMenuId = signal<number | null>(null);
  const emailCompactModeIds = signal<ReadonlySet<number>>(new Set());
  const emailPaperModeMap = signal<Record<number, EmailPaperMode>>({});
  const emailAllowImagesMsgIds = signal<ReadonlySet<number>>(new Set());
  const activeEmailWebViewId = signal<number | null>(null);
  const emailReaderModalMsgId = signal<number | null>(null);
  const emailHtmlCache = signal<Record<number, EmailLoadedHtml>>({});
  /** RS #580 B3: a link the email WebView refused to navigate to; opened only when the person confirms. */
  const emailPendingLink = signal<string | null>(null);
  const loadingEmailSpoolIds = new Set<number>();

  void WebView.available()
    .then((ok) => webViewAvailable.set(Boolean(ok)))
    .catch(() => webViewAvailable.set(false));
  void loadAllowedImageSenders();

  const resetEmailReaderState = () => {
    emailExpandedMap.set({});
    emailQuoteExpandedIds.set(new Set());
    emailDetailsPopoverId.set(null);
    emailMoreMenuId.set(null);
    emailCompactModeIds.set(new Set());
    emailPaperModeMap.set({});
    emailAllowImagesMsgIds.set(new Set());
    activeEmailWebViewId.set(null);
    emailReaderModalMsgId.set(null);
    emailHtmlCache.set({});
    emailPendingLink.set(null);
    loadingEmailSpoolIds.clear();
  };

  const galleryMediaErrors = signal<Record<number, string>>({});
  const setGalleryMediaError = (attId: number, message: string) => {
    const cur = galleryMediaErrors();
    if (cur[attId] === message) return;
    galleryMediaErrors.set({ ...cur, [attId]: message });
  };
  const clearGalleryMediaError = (attId: number) => {
    const cur = galleryMediaErrors();
    if (!(attId in cur)) return;
    const next = { ...cur };
    delete next[attId];
    galleryMediaErrors.set(next);
  };

  const fetchAttachmentMedia = async (attId: number, localPath?: string | null, mimeType?: string | null) => {
    const found = findAttachmentWithChannel(attId);
    const ch = found?.channel ?? singleChannelOf();
    const isWa = isWhatsappMediaAttachment(found?.att ?? null, ch);
    const isTg = !isWa && isTelegramMediaChannel(ch);
    const channelArg = isWa ? "whatsapp" : isTg ? "telegram" : undefined;
    clearGalleryMediaError(attId);
    try {
      const res = (await (channelArg !== undefined
        ? ConversationNetwork.attachmentMediaDataUrl(attId, localPath ?? null, mimeType ?? null, channelArg)
        : ConversationNetwork.attachmentMediaDataUrl(
            attId,
            localPath ?? null,
            mimeType ?? null,
          ))) as AttachmentMediaPayload | null;
      if (res && typeof res.localPath === "string" && res.localPath !== "" && found?.att?.localPath !== res.localPath) {
        cacheAttachmentLocalPath(attId, res.localPath, res.mimeType ?? null);
      }
      if (!res || typeof res.dataUrl !== "string" || res.dataUrl === "") {
        setGalleryMediaError(attId, "Không thể hiển thị ảnh này.");
      }
      return res;
    } catch (e) {
      const shown =
        (e instanceof GapError && e.userMessage) || (e instanceof CoreError && e.userMessage === true)
          ? e.message
          : isWa
            ? whatsappMediaError(e).message
            : "Không thể hiển thị ảnh này.";
      setGalleryMediaError(attId, shown);
      throw e;
    }
  };

  // Inline media cache (LRU capped at MAX_RESOLVED_MEDIA = 8, epoch-fenced & cleared on thread switch)
  const resolvedMedia = signal<Record<number, AttachmentMediaPayload>>({});
  const mediaFailedIds = signal<Set<number>>(new Set());
  const mediaCache = createMediaLoadController<AttachmentMediaPayload>({
    fetchMedia: fetchAttachmentMedia,
    onResolvedChange: (entries) => resolvedMedia.set(entries),
    onFailedChange: (failedIds) => mediaFailedIds.set(failedIds),
    maxEntries: MAX_RESOLVED_MEDIA,
  });
  // Lightbox-only cache (LRU capped at MAX_GALLERY_RESOLVED_MEDIA = 2, cleared on close & thread switch). Paging through
  // photos here never evicts the bubbles' own images from `mediaCache` (RS #414 B1).
  const galleryResolvedMedia = signal<Record<number, AttachmentMediaPayload>>({});
  const galleryMediaCache = createMediaLoadController<AttachmentMediaPayload>({
    fetchMedia: fetchAttachmentMedia,
    onResolvedChange: (entries) => galleryResolvedMedia.set(entries),
    onFailedChange: () => {},
    maxEntries: MAX_GALLERY_RESOLVED_MEDIA,
  });
  const galleryMedia = () => ({ ...resolvedMedia(), ...galleryResolvedMedia() });
  // RS #454: <=320px thumbnail `file://` URLs (worker `attachmentThumbnail`) for the bubbles, the collage and the lightbox
  // filmstrip. LRU 48, epoch-fenced, cleared on thread switch and unmount. A bubble never decodes a full-size
  // `remoteUrl` as its preview: it waits for the thumbnail (placeholder of the standard box) and falls back to the old
  // path only when the worker cannot make one (`thumbFailedIds`).
  const resolvedThumbs = signal<Record<number, ThumbnailImage>>({});
  const thumbFailedIds = signal<Set<number>>(new Set());
  const thumbCache = createThumbnailController({
    fetchThumb: (attId, localPath) => {
      const found = findAttachmentWithChannel(attId);
      const ch = found?.channel ?? singleChannelOf();
      // RS #554: never ask rsale-media-worker to fetch encrypted `*.whatsapp.net` ciphertext; decrypt via wa-worker instead.
      if (isWhatsappMediaAttachment(found?.att ?? null, ch) && !(typeof localPath === "string" && localPath.trim() !== "")) {
        return Promise.resolve(null);
      }
      if (isTelegramMediaChannel(ch)) {
        return ConversationNetwork.attachmentThumbnail(attId, localPath ?? null, {
          maxEdge: 320,
          channel: "telegram",
        }) as Promise<ThumbnailImage | null>;
      }
      return ConversationNetwork.attachmentThumbnail(attId, localPath ?? null, { maxEdge: 320 }) as Promise<ThumbnailImage | null>;
    },
    onResolvedChange: (entries) => resolvedThumbs.set(entries),
    onFailedChange: (failedIds) => thumbFailedIds.set(failedIds),
  });
  let composerInput: InputRef | null = null;
  /**
   * RS #547: move keyboard focus to `<Input testID="composer">` and place the caret at `caret` (default: UTF-16 end
   * of the latest `draft()`). Called synchronously in the same turn as state/popover updates so:
   *  1. NSH `<Popover>` sees an outside `focus()` in the same turn as closing and does not restore focus to its trigger.
   *  2. NSH emits layout (`composer-reply-bar`) and `InputValue` before `Command { Focus }` and `Command { SetSelection }`
   *     in the same mount batch.
   * Async callers (file picker, clipboard, drop) pass `expectedKey` so switching threads mid-flight never steals focus.
   */
  const focusComposer = (opts?: { caret?: number; expectedKey?: string | null }) => {
    const cur = current();
    if (!cur) return;
    if (opts?.expectedKey !== undefined && cur.key !== opts.expectedKey) return;
    const input = composerInput;
    if (!input) return;
    const len = draft().length;
    const pos = opts?.caret !== undefined ? Math.max(0, Math.min(len, opts.caret)) : len;
    input.focus();
    input.setSelection(pos, pos);
  };
  const ensureAttachmentThumb = (attId: number, localPath?: string | null) => {
    thumbCache.ensure(attId, localPath ?? null);
  };
  const galleryOpen = signal(false);
  const galleryFallback = signal<GalleryImageItem | null>(null);
  const galleryIndex = signal(0);

  // RS #526 / #553: the in-app video viewer (all channels). Plays a validated spool `file://` or a loopback Range stream.
  const videoViewOpen = signal(false);
  const videoViewItem = signal<VideoViewerItem | null>(null);
  const videoViewStatus = signal<VideoViewerStatus>("loading");
  const videoViewSrc = signal("");
  const videoViewIsStream = signal(false);
  const videoViewError = signal("");
  let videoViewAtt: ConversationAttachment | null = null;
  let videoViewChannel: string | null = null;
  let videoViewLocalPath: string | null = null;
  let videoViewToken = 0;

  // Message & thread action modals
  const forwardTargetMsg = signal<Message | null>(null);
  const forwardEmailMsg = signal<TimelineMessage | null>(null);
  const recallTargetMsg = signal<Message | null>(null);
  const groupMembersOpen = signal(false);
  const memberProfile = signal<GroupMemberProfileTarget | null>(null);
  const syncingGroup = signal(false);
  // RS #422: server-side (Zalo) cursor paging of a group's history, once the local SQLite pages are exhausted.
  const zaloHasMore = signal(false);
  const zaloLoadingMore = signal(false);
  const localExhausted = signal(false);
  const deleteConvOpen = signal(false);
  /** RS #494: the chat header ⋯ menu and the lead-link dialog its items ask for. */
  const convMenuOpen = signal(false);
  const leadLinkRequest = signal<LeadLinkRequest | null>(null);
  // RS #426: "who reacted" popover (one for the whole timeline), right info drawer, multi-select and the "Đã ghim" strip.
  const activeReactionActorsKey = signal<string | null>(null);
  const infoDrawerOpen = signal(false);
  const screenWidth = signal(0);
  // The drawer stays mounted for its 150ms exit (RS #456), then unmounts; 0ms under reduceMotion().
  const drawerMounted = signal(false);
  const drawerClosing = signal(false);
  let drawerExitTimer: ReturnType<typeof setTimeout> | null = null;
  effect(() => {
    const open = infoDrawerOpen();
    if (drawerExitTimer !== null) {
      clearTimeout(drawerExitTimer);
      drawerExitTimer = null;
    }
    if (open) {
      drawerClosing.set(false);
      drawerMounted.set(true);
    } else if (drawerMounted()) {
      if (reduceMotion()) {
        drawerMounted.set(false);
        return;
      }
      drawerClosing.set(true);
      drawerExitTimer = setTimeout(() => {
        drawerExitTimer = null;
        drawerMounted.set(false);
        drawerClosing.set(false);
      }, 150);
    }
  });
  // RS #625: inbox + info drawer leave ~100px for the chat at 960x600, so the inbox steps aside (still mounted,
  // keeping its scroll position) while the drawer is up.
  const inboxYields = () =>
    drawerMounted() && screenWidth() > 0 && screenWidth() - INBOX_WIDTH - INFO_DRAWER_WIDTH < MIN_CHAT_WIDTH;
  const selectMode = signal(false);
  const selectedKeys = signal<Set<string>>(new Set());
  const batchDeleteItems = signal<InboxItem[]>([]);
  const batchBusy = signal(false);
  const pinStripOpen = signal(true);

  let chatListRef: ListRef | null = null;
  let before: unknown | null = null;
  let loadingOlder = false;
  let olderPromise: Promise<void> | null = null;
  let opened = 0;
  /** Bumped when another conversation is picked (or the screen closes): drops late Zalo sync answers. */
  let zaloEpoch = 0;
  const ZALO_SCROLL_PULL_MIN_MESSAGES = 20;
  let zaloServerCursor: string | null = null;
  /** RS #432: the server said the next page is a `getoldv2` page; sent back as `isOld: true` (never `false`). */
  let zaloServerIsOld = false;
  let zaloServerBusy = false;
  /** Zalo groups already auto-synced in this session (one `zalo.sync_group_history` per group, no API spam). */
  const zaloAutoSynced = new Set<number>();
  /** RS #432: auto-sync attempts per group that found nothing yet; an empty group may retry on reopen, capped so it never spams. */
  const zaloAutoSyncTries = new Map<number, number>();
  const ZALO_AUTO_SYNC_MAX_TRIES = 3;
  let pinEpoch = 0;
  let jumpEpoch = 0;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let attachmentSeq = 0;

  const closeQuickPicker = () => {
    quickPickerOpen.set(false);
    quickPickerSlashDriven.set(false);
    activeSlashToken.set(null);
  };

  const closeAllPopovers = () => {
    activeReactionMessageId.set(null);
    activeReactionActorsKey.set(null);
    emailDetailsPopoverId.set(null);
    emailMoreMenuId.set(null);
    emojiPickerOpen.set(false);
    closeQuickPicker();
    tabMoreOpen.set(false);
    channelMenuOpen.set(false);
  };

  const setReactionPickerOpen = (messageId: number, open: boolean) => {
    if (open) {
      emojiPickerOpen.set(false);
      closeQuickPicker();
      activeReactionMessageId.set(messageId);
    } else if (activeReactionMessageId() === messageId) {
      activeReactionMessageId.set(null);
    }
  };

  const setEmojiPickerOpen = (open: boolean) => {
    if (open) {
      activeReactionMessageId.set(null);
      closeQuickPicker();
    }
    emojiPickerOpen.set(open);
  };

  const setQuickPickerOpen = (open: boolean, opts?: { resetQuery?: boolean }) => {
    if (open) {
      activeReactionMessageId.set(null);
      emojiPickerOpen.set(false);
      if (opts?.resetQuery) {
        quickPickerSlashDriven.set(false);
        activeSlashToken.set(null);
        quickPickerQuery.set("");
      }
      quickPickerOpen.set(true);
      void loadQuickTemplates();
    } else {
      closeQuickPicker();
    }
  };

  const clearMediaCache = () => {
    mediaCache.clear();
    galleryMediaCache.clear();
    galleryMediaErrors.set({});
    thumbCache.clear();
  };

  const resolveActiveTarget = (c: InboxItem | null): InboxReplyTarget | null => {
    if (!c || c.replyTargets.length === 0) return null;
    const chosenId = selectedTargetId();
    if (chosenId !== null) {
      const found = c.replyTargets.find((t) => t.conversationId === chosenId);
      if (found) return found;
    }
    return c.replyTargets[0] ?? null;
  };

  const syncComposerTarget = (c: InboxItem, enabledKeys: readonly string[]) => {
    const prevTarget = resolveActiveTarget(c);
    const nextTarget = resolveComposerTargetForActiveKeys(
      c.replyTargets,
      selectedTargetId(),
      enabledKeys,
    );
    const nextId = nextTarget?.conversationId ?? null;
    if (nextId !== selectedTargetId()) {
      selectedTargetId.set(nextId);
    }
    if (
      prevTarget &&
      normalizeChannelKey(prevTarget.channel) === "messenger" &&
      (!nextTarget || normalizeChannelKey(nextTarget.channel) !== "messenger")
    ) {
      fbSelectedTag.set(null);
    }
  };

  const targetOptionsOf = (c: InboxItem) => resolveTargetFilterOptions(c, accountMetaMap());

  const syncActiveChannelsForItem = (c: InboxItem): string[] => {
    const available = targetOptionsOf(c).map((o) => o.key ?? o.normalized);
    const next = reconcileActiveFilterKeys(available, activeChannelsPerKey.get(c.key));
    if (available.length > 0) {
      activeChannelsPerKey.set(c.key, next);
    } else {
      activeChannelsPerKey.delete(c.key);
    }
    activeChannels.set(next);
    return next;
  };

  const reconcileAfterInboxPage = (items: InboxItem[]) => {
    for (const item of items) {
      const stored = activeChannelsPerKey.get(item.key);
      if (stored) {
        const available = targetOptionsOf(item).map((o) => o.key ?? o.normalized);
        if (available.length === 0) {
          activeChannelsPerKey.delete(item.key);
        } else {
          activeChannelsPerKey.set(item.key, reconcileActiveFilterKeys(available, stored));
        }
      }
    }
    const cur = current();
    if (!cur) return;
    const updated = items.find((i) => i.key === cur.key);
    if (!updated) return;
    const prevAvail = targetOptionsOf(cur).map((o) => o.key ?? o.normalized);
    const nextAvail = targetOptionsOf(updated).map((o) => o.key ?? o.normalized);
    const wasAll = prevAvail.length > 0 && isAllFilterKeysActive(prevAvail, activeChannels());
    const nextActive = wasAll
      ? [...nextAvail]
      : reconcileActiveFilterKeys(nextAvail, activeChannelsPerKey.get(updated.key));
    if (nextAvail.length > 0) activeChannelsPerKey.set(updated.key, nextActive);
    else activeChannelsPerKey.delete(updated.key);
    // RS #437: a profile enrich (title, avatar, pin, mute, members) must refresh the open header at once, but only a change
    // of the channels / reply targets may recompute the active channels and the send target (draft, reply and scroll stay).
    const channelsChanged =
      inboxChannelsChanged(cur, updated) ||
      nextAvail.length !== prevAvail.length ||
      nextAvail.some((k, idx) => k !== prevAvail[idx]);
    const profileChanged = inboxProfileChanged(cur, updated);
    if (profileChanged || channelsChanged) {
      current.set({ ...updated, unreadCount: cur.unreadCount === 0 ? 0 : updated.unreadCount });
    }
    if (channelsChanged) {
      activeChannels.set(nextActive);
      syncComposerTarget(updated, nextActive);
    }
  };

  /** Keys whose `markRead` is still on its way to the core: a reload in between must not bring their badge back (RS #426). */
  const markReadInflight = new Set<string>();
  /** The conversation the user marked unread by hand: it keeps its badge until another one is opened or a new message is read at its end. */
  let manualUnreadKey: string | null = null;

  /** The open conversation, at its end (or being marked read): whatever unread count a reload brings for it is stale. */
  const holdsRead = (key: string): boolean => {
    const cur = current();
    if (!cur || cur.key !== key || key === manualUnreadKey) return false;
    return isAtBottom() || markReadInflight.has(key);
  };
  const withoutUnread = (r: InboxItem): InboxItem => {
    const badgesUnread = (r.channels ?? []).some((b) => b.unreadCount > 0);
    if (r.unreadCount === 0 && !badgesUnread) return r;
    return { ...r, unreadCount: 0, channels: r.channels?.map((b) => (b.unreadCount === 0 ? b : { ...b, unreadCount: 0 })) };
  };
  const guardUnread = (rows: InboxItem[]): InboxItem[] => rows.map((r) => (holdsRead(r.key) ? withoutUnread(r) : r));
  /** The key `Conversations.inboxCounts` must count as read: the open conversation `guardUnread` holds read, else null (RS #492, N-a). */
  const heldReadKey = (): string | null => {
    const cur = current();
    return cur && holdsRead(cur.key) ? cur.key : null;
  };

  const inbox = pager<InboxItem>(
    async (cursor) => {
      await startCore();
      await loadInboxChannels();
      const page = (await Conversations.inboxPage(
        inboxQuery(tab(), effectiveChannels(), search(), effectiveAccountIds()),
        cursor,
        50,
      )) as Page<InboxItem>;
      if (Array.isArray(page.items)) {
        page.items = guardUnread(page.items);
        if (cursor === null) reconcileAfterInboxPage(page.items);
      }
      return page;
    },
    (e, retry) => { inboxFailed.set(true); report(e, { retry }); },
  );

  /** Background sync of the loaded rows (never shrinks the list to page 1, keeps scroll position): RS #442. */
  const refreshInbox = () => inbox.refreshLoaded((r) => r.key, 50);
  /** Conversations whose read/unread flag the user just flipped: the `metadata` echo of the core must not reload the list (no jitter). */
  const justToggled = new Map<number, number>();
  const JUST_TOGGLED_MS = 2500;
  const rememberToggled = (c: InboxItem) => {
    const until = Date.now() + JUST_TOGGLED_MS;
    for (const id of itemConversationIds(c)) justToggled.set(id, until);
  };
  const recentlyToggled = (convId: number): boolean => {
    const until = justToggled.get(convId);
    if (until === undefined) return false;
    if (until < Date.now()) { justToggled.delete(convId); return false; }
    return true;
  };
  /** Message ids already counted into an unread badge: a status upgrade of the same message never adds another. */
  const countedDeltaIds = new Set<number>();

  const cursorOf = (page: TimelinePage) => page.nextCursor ?? page.nextBefore ?? null;

  const pinnedIdSet = computed(() => new Set(pins().map((p) => p.messageId)));
  const threadMatches = computed(() => findThreadMatches(messages(), threadSearchQuery()));
  const activeMatchId = computed(() => {
    const matches = threadMatches();
    if (matches.length === 0) return null;
    const idx = stepMatchIndex(threadMatchIndex(), 0, matches.length);
    return matches[idx] ?? null;
  });
  const activeMatchMessage = computed(() => {
    const id = activeMatchId();
    if (id === null) return null;
    return messages().find((m) => m.id === id) ?? null;
  });

  const activeTarget = () => resolveActiveTarget(current());
  /** RS #571: email thread detection & latest Subject auto-fill (Re: dedup, 0 per-row signals). */
  const isEmailThread = computed(() => isEmailThreadConversation(current(), messages()));
  const threadEmailSubject = computed(() =>
    isEmailThread() ? extractThreadEmailSubject(messages(), current()?.title) : "",
  );
  const isEmailRowMessage = (m: TimelineMessage): boolean => {
    if (isRecalledMessage(m)) return false;
    const ch = m.channel || activeTarget()?.channel || current()?.channels?.[0]?.channel || "";
    if (normalizeChannelKey(ch) !== "email") return false;
    // RS #580 B1: only real email rows (with email metadata) use the accordion card; others stay MessageBubble.
    return hasEnterpriseEmailMeta(parseEmailMessageMeta(m));
  };
  const emailMessages = computed(() => messages().filter((m) => isEmailRowMessage(m)));
  const isMultiEmailThread = computed(() => emailMessages().length >= 2);
  const latestEmailMsgId = computed(() => {
    const list = emailMessages();
    return list.length > 0 ? list[list.length - 1]!.id : null;
  });
  const isEmailExpanded = (msgId: number): boolean => {
    const override = emailExpandedMap()[msgId];
    if (override !== undefined) return override;
    return !isMultiEmailThread() || msgId === latestEmailMsgId();
  };
  const toggleEmailExpand = (msgId: number) => {
    closeAllPopovers();
    const nextExpanded = !isEmailExpanded(msgId);
    emailExpandedMap.set({ ...emailExpandedMap(), [msgId]: nextExpanded });
    if (nextExpanded && emailReaderModalMsgId() === null) {
      const msg = messages().find((m) => m.id === msgId);
      const meta = msg ? parseEmailMessageMeta(msg) : null;
      if (meta?.hasHtml && meta?.isRichHtml && !emailCompactModeIds().has(msgId)) {
        activeEmailWebViewId.set(msgId);
      }
    } else if (!nextExpanded && activeEmailWebViewId() === msgId) {
      activeEmailWebViewId.set(null);
    }
  };
  const toggleEmailQuote = (msgId: number) => {
    const next = new Set(emailQuoteExpandedIds());
    if (next.has(msgId)) next.delete(msgId);
    else next.add(msgId);
    emailQuoteExpandedIds.set(next);
  };
  const toggleEmailCompactMode = (msgId: number) => {
    const next = new Set(emailCompactModeIds());
    const willBeCompact = !next.has(msgId);
    if (willBeCompact) {
      next.add(msgId);
      if (activeEmailWebViewId() === msgId) activeEmailWebViewId.set(null);
    } else {
      next.delete(msgId);
      if (emailReaderModalMsgId() === null) activeEmailWebViewId.set(msgId);
    }
    emailCompactModeIds.set(next);
  };
  const toggleEmailPaperMode = (msgId: number) => {
    const curMode = emailPaperModeMap()[msgId] ?? "light";
    emailPaperModeMap.set({ ...emailPaperModeMap(), [msgId]: curMode === "dark" ? "light" : "dark" });
  };
  const allowEmailImagesOnce = (msgId: number) => {
    const next = new Set(emailAllowImagesMsgIds());
    next.add(msgId);
    emailAllowImagesMsgIds.set(next);
  };
  const alwaysAllowEmailSenderImages = (senderEmail: string) => {
    void allowImageSender(senderEmail).then((saved) => {
      if (saved) notify(`Đã luôn cho phép tải ảnh từ ${senderEmail}.`, "success");
    });
  };
  /**
   * RS #580 B3 (zero-click guard): `ERR_ACCESS_DENIED` fires for a real click AND for an automatic navigation
   * (`<meta refresh>` / redirect), so it is never a user gesture. Only raise the confirm bar; the link is opened
   * by `confirmEmailLink`, which runs from the "Mở" button press.
   */
  const handleEmailWebViewError = (e: WebViewErrorLike) => {
    const url = extractWebViewDeniedUrl(e);
    if (url !== null) emailPendingLink.set(url);
  };
  const confirmEmailLink = (url: string) => {
    emailPendingLink.set(null);
    void openEmailExternalUrl(url);
  };
  const cancelEmailLink = () => emailPendingLink.set(null);
  const emailReaderModalMessage = computed<TimelineMessage | null>(() => {
    const id = emailReaderModalMsgId();
    if (id === null) return null;
    return messages().find((m) => m.id === id) ?? null;
  });
  const myEmailAddresses = computed<string[]>(() =>
    managedAccounts()
      .filter((a) => normalizeChannelKey(a.channel) === "email")
      .flatMap((a) => [a.displayName ?? "", a.providerAccountKey.replace(/^email:/iu, "")])
      .filter((s) => s.includes("@")),
  );
  const handleReplyEmailAction = (m: TimelineMessage, mode: "reply" | "reply_all" | "forward") => {
    closeAllPopovers();
    emailReaderModalMsgId.set(null);
    if (mode === "forward") {
      forwardEmailMsg.set(m);
      return;
    }
    const meta = parseEmailMessageMeta(m);
    if (typeof m.conversationId === "number" && m.conversationId > 0) {
      selectedTargetId.set(m.conversationId);
    }
    const baseSubj = meta?.subject ?? threadEmailSubject();
    emailSubjectDirty.set(true);
    if (mode === "reply_all") {
      emailSubject.set(formatReplySubject(baseSubj));
      emailCc.set(buildReplyAllCc(meta, myEmailAddresses()));
    } else {
      emailSubject.set(formatReplySubject(baseSubj));
      emailCc.set("");
    }
    focusComposer();
  };

  // Load HTML spool files on demand for expanded email messages & open reader modal (epoch-fenced, outside <List>)
  effect(() => {
    const list = emailMessages();
    const expanded = emailExpandedMap();
    const modalId = emailReaderModalMsgId();
    const cache = emailHtmlCache();
    const latestId = latestEmailMsgId();
    const multi = list.length >= 2;
    const epoch = opened;

    for (const m of list) {
      const isExp =
        m.id === modalId ||
        (expanded[m.id] !== undefined ? expanded[m.id] === true : !multi || m.id === latestId);
      if (!isExp) continue;
      const meta = parseEmailMessageMeta(m);
      if (!meta?.hasHtml || !meta.htmlSpoolPath) continue;
      if (cache[m.id] !== undefined) {
        if (
          meta.isRichHtml &&
          activeEmailWebViewId() === null &&
          modalId === null &&
          !emailCompactModeIds().has(m.id)
        ) {
          activeEmailWebViewId.set(m.id);
        }
        continue;
      }
      if (loadingEmailSpoolIds.has(m.id)) continue;
      loadingEmailSpoolIds.add(m.id);
      const spoolPath = meta.htmlSpoolPath;
      const cidMap = meta.cidMap;
      const isRich = Boolean(meta.isRichHtml);
      void coreDataDir()
        .then((dir) => loadEmailHtmlSpool(spoolPath, cidMap, dir))
        .then((loaded) => {
          loadingEmailSpoolIds.delete(m.id);
          if (epoch !== opened || !loaded) return;
          emailHtmlCache.set({ ...emailHtmlCache(), [m.id]: loaded });
          if (
            isRich &&
            activeEmailWebViewId() === null &&
            emailReaderModalMsgId() === null &&
            !emailCompactModeIds().has(m.id)
          ) {
            activeEmailWebViewId.set(m.id);
          }
        })
        .catch(() => {
          loadingEmailSpoolIds.delete(m.id);
        });
    }
  });
  const syncEmailSubjectFromThread = (c: InboxItem, msgs: readonly TimelineMessage[]) => {
    if (emailSubjectDirty()) return;
    if (!isEmailThreadConversation(c, msgs)) return;
    const raw = extractThreadEmailSubject(msgs, c.title);
    const formatted = formatReplySubject(raw);
    if (formatted !== "") emailSubject.set(formatted);
  };
  /** RS #570 Sticky-Reply Guard: warns if the user manually switched away from the latest inbound account. */
  const stickyWarning = computed(() =>
    evaluateStickyReplyMismatch(current()?.replyTargets ?? [], activeTarget()?.conversationId ?? null, accountMetaMap()),
  );
  const isFacebookThread = () => activeTarget()?.channel === "messenger";
  const facebookLastInbound = () => resolveFacebookLastInboundAt(activeTarget(), messages());
  /** RS #494: the channel chip of a bubble is only for a conversation merged from several channels. */
  const mergedChannels = () => canFilterConversationChannels(current());
  const isActiveGroup = () => isGroupConversation(current());
  /** RS #522: a WhatsApp channel: a group-like chat with no member list to show. */
  const isActiveNewsletter = () => current()?.kind === "newsletter";
  const isZaloGroup = () => isActiveGroup() && normalizeChannelKey(activeTarget()?.channel) === "zalo";

  const displayRows = computed<TimelineDisplayRow[]>(() =>
    groupTimelineDisplayRows(messages(), {
      fallbackChannel: activeTarget()?.channel ?? current()?.channels?.[0]?.channel ?? "",
      nowMs: fbNow(),
    }),
  );

  /** RS #494: the date separators stick to the top of the timeline while their day scrolls. */
  const stickyDateIndices = computed<number[]>(() => stickyDateSeparatorIndices(displayRows()));
  /** Follows the newest message: state first, then the native scroll once the rows have been laid out. */
  let scrollSettleTimer: ReturnType<typeof setTimeout> | null = null;
  const scrollToBottom = (animated = true) => {
    isAtBottom.set(true);
    unreadBelowCount.set(0);
    // `displayRows()` has already been recomputed by the time this runs, so the list knows its new end.
    chatListRef?.scrollToEnd({ animated });
    // A new row (several lines, an image) can finish measuring one frame later (GTK4): settle once more, newest timer wins.
    if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
    scrollSettleTimer = setTimeout(() => {
      scrollSettleTimer = null;
      if (isAtBottom()) chatListRef?.scrollToEnd({ animated });
    }, 32);
  };

  const reactiveGalleryImages = computed<GalleryImageItem[]>(() => {
    const list = collectGalleryImages(messages(), galleryMedia(), { resolved: resolvedThumbs(), failed: thumbFailedIds() });
    const fb = galleryFallback();
    if (fb && !list.some((item) => item.key === fb.key)) {
      return [...list, fb];
    }
    return list;
  });

  const replyingToFormatted = (): Message | null => {
    const m = replyingTo();
    if (!m || !m.textContent) return m;
    const formatted = formatEmoticons(m.textContent);
    return formatted === m.textContent ? m : { ...m, textContent: formatted };
  };

  const fetchTimelinePage = async (
    c: InboxItem,
    cursor: unknown | null,
    channelsOverride?: readonly string[],
  ): Promise<TimelinePage> => {
    const opts = targetOptionsOf(c);
    const availableKeys = opts.map((o) => o.key ?? o.normalized);
    const effectiveActive = reconcileActiveFilterKeys(availableKeys, channelsOverride ?? activeChannels());
    let page: TimelinePage;
    if (c.kind === "customer" && typeof c.leadId === "number") {
      const ch =
        effectiveActive.length > 0
          ? activeChannelsForFilterKeys(opts, effectiveActive)
          : c.channels && c.channels.length > 0
            ? c.channels.map((b) => b.channel)
            : ["zalo", "whatsapp", "messenger", "email"];
      page = (await ConversationActions.contactTimeline(c.leadId, ch, cursor, 50)) as TimelinePage;
    } else if (c.kind === "unknown" && typeof c.identityId === "number") {
      page = (await ConversationActions.identityTimeline(c.identityId, cursor, 50)) as TimelinePage;
    } else {
      const convId = resolveActiveTarget(c)?.conversationId ?? newsletterConversationId(c);
      if (convId === null || convId === undefined) return { items: [], nextCursor: null };
      page = (await Conversations.timeline(convId, cursor, 50)) as TimelinePage;
    }
    if (!isGroupConversation(c) && availableKeys.length >= 2 && !isAllFilterKeysActive(availableKeys, effectiveActive)) {
      return {
        ...page,
        items: filterMessagesByTargetKeys(page.items, c, effectiveActive, accountMetaMap()),
      };
    }
    return page;
  };

  const loadPins = async (c: InboxItem) => {
    pinEpoch += 1;
    const mine = pinEpoch;
    const convIds = itemConversationIds(c);
    if (convIds.length === 0) {
      pins.set([]);
      activePinIndex.set(0);
      return;
    }
    try {
      const lists = await Promise.all(
        convIds.map((id) => ConversationActions.pinnedMessages(id) as Promise<PinnedMessage[]>),
      );
      if (mine !== pinEpoch) return;
      pins.set(mergePinnedMessages(lists));
      activePinIndex.set(0);
    } catch {
      if (mine === pinEpoch) pins.set([]);
    }
  };

  const loadQuickTemplates = async () => {
    try {
      await startCore();
      const rows = (await ConversationActions.quickTemplates({ includeInactive: true })) as QuickTemplate[];
      quickTemplates.set(Array.isArray(rows) ? rows : []);
    } catch {
      // Quick templates are auxiliary; keep existing list and retry on next manager open.
    }
  };

  const clearStagedAttachments = () => {
    const prev = attachments();
    attachments.set([]);
    for (const item of prev) {
      revokeMediaUrl(item.thumbnailDataUrl);
      if (item.stagedAttachmentId !== null) {
        void ConversationNetwork.discardStagedAttachment(item.stagedAttachmentId).catch(() => {});
      }
    }
  };

  /** Shows the badge as read at once; the core catches up (and says so with an event). */
  const markRead = (c: InboxItem, force = false) => {
    // `force`: a message arrived while this conversation was open, so the copy in `current()` still says 0 unread.
    if (c.unreadCount <= 0 && !force) return;
    if (manualUnreadKey === c.key) manualUnreadKey = null;
    markReadInflight.add(c.key);
    rememberToggled(c);
    inbox.patch((rows) => rows.map((r) => (r.key === c.key ? withoutUnread(r) : r)));
    current.set(withoutUnread(c));
    const done = () => { markReadInflight.delete(c.key); };
    let call: Promise<unknown>;
    try {
      call = Promise.resolve(Conversations.markRead(c.key));
    } catch (e) {
      call = Promise.reject(e);
    }
    void call.then(done, () => { done(); void refreshInbox(); });
  };

  /** "Đánh dấu chưa đọc": the badge stays until the user opens another conversation or a new message is read at the end. */
  const markUnreadManually = (c: InboxItem) => {
    manualUnreadKey = c.key;
    rememberToggled(c);
    const bump = (r: InboxItem): InboxItem => (r.unreadCount > 0 ? r : { ...r, unreadCount: 1 });
    inbox.patch((rows) => rows.map((r) => (r.key === c.key ? bump(r) : r)));
    const cur = current();
    if (cur && cur.key === c.key) current.set(bump(cur));
    let call: Promise<unknown>;
    try {
      call = Promise.resolve(Conversations.markUnread(c.key));
    } catch (e) {
      call = Promise.reject(e);
    }
    void call.catch((e) => { if (manualUnreadKey === c.key) manualUnreadKey = null; report(e, { retry: () => markUnreadManually(c) }); void refreshInbox(); });
  };

  /** A new message of the open conversation while the user is at its end: read at once, follow it down, never leave a badge. */
  const followNewInbound = () => {
    const cur = current();
    if (cur) markRead(cur, true);
    scrollToBottom(true);
  };

  /** The list reached its end again: the "N tin mới" badge is spent and the conversation is read. */
  const reachedBottom = () => {
    isAtBottom.set(true);
    if (unreadBelowCount() > 0) {
      unreadBelowCount.set(0);
      const c = current();
      if (c) markRead(c, true);
    }
  };

  /** RS #435: bursts of `conversation-invalidated` (reconnect, backfill, pending reactions) collapse into leading + trailing reloads. */
  const timelineRefresh = createRefreshCoalescer();

  /**
   * RS #580 N2: opening an email thread whose newest row is an email card lands on that card's HEAD (sender, subject,
   * actions) instead of the bottom of a tall expanded body. Epoch-fenced; runs after the list has measured its rows.
   */
  const alignLatestEmailCard = (epoch: number) => {
    setTimeout(() => {
      if (epoch !== opened) return;
      const latest = latestEmailMsgId();
      const all = messages();
      if (latest === null || all.length === 0 || all[all.length - 1]!.id !== latest) return;
      const index = findDisplayRowIndexForMessageId(displayRows(), latest);
      if (index < 0) return;
      chatListRef?.scrollToIndex({ index, animated: false, viewPosition: 0 });
    }, 64);
  };

  const loadTimeline = async (c: InboxItem, channelsOverride?: readonly string[]) => {
    opened += 1;
    const mine = opened;
    // RS #435: a coalesced reload queued for the conversation we just left must never write into this one.
    timelineRefresh.cancel();
    loadingOlder = false;
    isAtBottom.set(true);
    unreadBelowCount.set(0);
    timelineReady.set(false);
    timelineFailed.set(false);
    messages.set([]);
    before = null;
    localExhausted.set(false);
    if (c.kind !== "customer" && c.kind !== "unknown" && !resolveActiveTarget(c) && newsletterConversationId(c) === null) {
      timelineReady.set(true);
      return;
    }
    try {
      const page = await fetchTimelinePage(c, null, channelsOverride);
      if (mine !== opened) return;
      before = cursorOf(page);
      localExhausted.set(before === null);
      const merged = mergeMessages([], page.items);
      messages.set(merged);
      syncEmailSubjectFromThread(c, merged);
      timelineReady.set(true);
      alignLatestEmailCard(mine);
      if (c.key !== manualUnreadKey) markRead(c);
    } catch (e) {
      if (mine === opened) {
        timelineFailed.set(true);
        report(e, { refresh: () => { current.set(null); void inbox.reload(); }, retry: () => { void loadTimeline(c, channelsOverride); } });
      }
    }
  };

  const refreshTimeline = async (c: InboxItem) => {
    const mine = opened;
    try {
      const page = await fetchTimelinePage(c, null);
      if (mine !== opened) return;
      const fresh = countNewInboundMessages(messages(), page.items);
      const follow = isAtBottom();
      if (!follow) unreadBelowCount.set(unreadBelowCount() + fresh);
      const merged = mergeMessages(messages(), page.items);
      messages.set(merged);
      syncEmailSubjectFromThread(c, merged);
      if (follow && fresh > 0) followNewInbound();
    } catch {
      // Background refresh failure is non-fatal.
    }
  };

  const older = async () => {
    const c = current();
    if (!c) return;
    if (before === null) {
      // Local SQLite is at its bottom: a Zalo group may still have older pages on the server.
      // A short thread fits the viewport, so "at the top" says nothing about the user's intent: it never chains server pulls
      // by itself (the "Tải thêm tin cũ từ Zalo" button serves it); only a thread long enough to scroll does.
      if (timelineReady() && messages().length >= ZALO_SCROLL_PULL_MIN_MESSAGES && canLoadOlderFromZalo()) await loadOlderFromZalo();
      return;
    }
    if (loadingOlder && olderPromise) {
      await olderPromise;
      return;
    }
    loadingOlder = true;
    const mine = opened;
    const run = (async () => {
      try {
        const page = await fetchTimelinePage(c, before);
        if (mine !== opened) return;
        before = cursorOf(page);
        localExhausted.set(before === null);
        messages.set(mergeMessages(messages(), page.items));
      } catch (e) {
        if (mine === opened) report(e, { retry: () => { void older(); } });
      } finally {
        if (mine === opened) {
          loadingOlder = false;
          olderPromise = null;
        }
      }
    })();
    olderPromise = run;
    await run;
  };

  const canLoadOlderFromZalo = () => isZaloGroup() && zaloHasMore() && localExhausted() && !zaloLoadingMore();

  /** After the server added older rows to SQLite: page the local timeline deeper until they are on screen. */
  const reloadLocalDeeper = async (c: InboxItem, added: number) => {
    const mine = opened;
    const target = messages().length + added;
    let page = await fetchTimelinePage(c, null);
    let cur = cursorOf(page);
    let merged = mergeMessages(messages(), page.items);
    let pages = 1;
    while (cur !== null && pages < 20 && merged.length < target) {
      page = await fetchTimelinePage(c, cur);
      cur = cursorOf(page);
      merged = mergeMessages(merged, page.items);
      pages += 1;
    }
    if (mine !== opened) return;
    before = cur;
    localExhausted.set(cur === null);
    messages.set(merged);
  };

  const applyZaloSync = (res: ZaloGroupHistorySyncResult | null | undefined) => {
    zaloServerCursor = typeof res?.nextCursor === "string" && res.nextCursor !== "" ? res.nextCursor : null;
    zaloHasMore.set(res?.hasMore === true && zaloServerCursor !== null);
    zaloServerIsOld = res?.isOld === true && zaloServerCursor !== null;
  };

  /** Pulls the next older page of a Zalo group from the server by cursor (scroll to top or the explicit button). */
  const loadOlderFromZalo = async () => {
    const c = current();
    const convId = activeTarget()?.conversationId;
    if (!c || !convId || zaloServerBusy || !isZaloGroup() || !zaloHasMore()) return;
    zaloServerBusy = true;
    zaloLoadingMore.set(true);
    const epoch = zaloEpoch;
    try {
      const res = zaloServerIsOld
        ? await Zalo.syncGroupHistory(convId, zaloServerCursor ?? undefined, 50, true)
        : await Zalo.syncGroupHistory(convId, zaloServerCursor ?? undefined, 50);
      if (epoch !== zaloEpoch) return;
      applyZaloSync(res);
      const added = typeof res?.added === "number" ? res.added : 0;
      if (added > 0) {
        refreshMentionMembers();
        await reloadLocalDeeper(c, added);
      }
    } catch (e) {
      if (epoch === zaloEpoch) report(e, { retry: () => { void loadOlderFromZalo(); } });
    } finally {
      if (epoch === zaloEpoch) {
        zaloServerBusy = false;
        zaloLoadingMore.set(false);
      }
    }
  };

  /** Opening a Zalo group quietly asks the server for its newest history once per session; never blocks, never reports. */
  const autoSyncZaloGroup = async (c: InboxItem) => {
    if (!isGroupConversation(c)) return;
    const t = resolveActiveTarget(c);
    if (!t || normalizeChannelKey(t.channel) !== "zalo" || zaloAutoSynced.has(t.conversationId)) return;
    zaloAutoSynced.add(t.conversationId);
    const tries = (zaloAutoSyncTries.get(t.conversationId) ?? 0) + 1;
    zaloAutoSyncTries.set(t.conversationId, tries);
    const epoch = zaloEpoch;
    const prevLastMs = parseTimestampMs(inbox.items().find((r) => r.key === c.key)?.lastMessageAt ?? c.lastMessageAt);
    try {
      const res = await Zalo.syncGroupHistory(t.conversationId);
      if (epoch !== zaloEpoch) return;
      applyZaloSync(res);
      if (typeof res?.added === "number" && res.added > 0) {
        zaloAutoSyncTries.delete(t.conversationId);
        refreshMentionMembers();
        // Captured BEFORE the timeline reload: a 0-message (0.1.0-21 style) group may already carry a lastMessageAt
        // while its timeline/preview is empty, so the "newer than the row" check alone would skip refreshInbox().
        const hadNothing =
          messages().length === 0 ||
          (inbox.items().find((r) => r.key === c.key)?.lastMessagePreview ?? c.lastMessagePreview ?? "").trim() === "";
        await refreshTimeline(c);
        // Refresh the list preview/order only when the sync brought something newer than the row shows (or the group had nothing):
        // an older history page must not reshuffle the inbox under the user's cursor (RS #442).
        const newestMs = messages().reduce((acc, m) => Math.max(acc, parseTimestampMs(m.occurredAt) || 0), 0);
        if (epoch === zaloEpoch && (hadNothing || Number.isNaN(prevLastMs) || newestMs > prevLastMs)) void refreshInbox();
      } else if (!(timelineReady() && messages().length > 0) && tries < ZALO_AUTO_SYNC_MAX_TRIES) {
        // Nothing arrived and the group is still empty (worker may be reconnecting): do not lock it for the whole session.
        zaloAutoSynced.delete(t.conversationId);
      }
    } catch {
      // Background sync is best-effort: the header button still reports errors.
      if (tries < ZALO_AUTO_SYNC_MAX_TRIES) zaloAutoSynced.delete(t.conversationId);
    }
  };

  const flashHighlight = (messageId: number) => {
    highlightedMessageId.set(messageId);
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      if (highlightedMessageId() === messageId) {
        highlightedMessageId.set(null);
      }
    }, 2500);
  };

  const jumpToMessage = async (targetMessageId: number) => {
    if (!Number.isFinite(targetMessageId) || targetMessageId <= 0) return;
    jumpEpoch += 1;
    const myJump = jumpEpoch;
    const myOpened = opened;

    let index = findDisplayRowIndexForMessageId(displayRows(), targetMessageId);
    let pagesFetched = 0;
    while (index < 0 && before !== null && pagesFetched < 10) {
      if (myJump !== jumpEpoch || myOpened !== opened) return;
      const prevBefore = before;
      const prevCount = messages().length;
      await older();
      if (myJump !== jumpEpoch || myOpened !== opened) return;
      pagesFetched += 1;
      index = findDisplayRowIndexForMessageId(displayRows(), targetMessageId);
      if (before === prevBefore && messages().length === prevCount) break;
    }

    if (myJump !== jumpEpoch || myOpened !== opened) return;
    if (index < 0) {
      notify("Không tìm thấy tin nhắn gốc trong lịch sử đã tải.", "info");
      return;
    }
    chatListRef?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    flashHighlight(targetMessageId);
  };

  const applyChannelFilter = (c: InboxItem, next: string[]) => {
    const prev = activeChannels();
    const same =
      prev.length === next.length &&
      prev.every((k, idx) => k === next[idx]);
    if (same) return;
    activeChannelsPerKey.set(c.key, next);
    activeChannels.set(next);
    syncComposerTarget(c, next);
    void loadTimeline(c, next);
  };

  const toggleChannelView = (keyOrCh: string) => {
    const c = current();
    if (!c || !canFilterConversationTargets(c)) return;
    const available = targetOptionsOf(c).map((o) => o.key ?? o.normalized);
    const next = toggleActiveFilterKey(available, activeChannels(), keyOrCh);
    applyChannelFilter(c, next);
  };

  const selectAllChannelViews = () => {
    const c = current();
    if (!c || !canFilterConversationTargets(c)) return;
    const available = targetOptionsOf(c).map((o) => o.key ?? o.normalized);
    if (isAllFilterKeysActive(available, activeChannels())) return;
    applyChannelFilter(c, available);
  };

  const choose = (c: InboxItem) => {
    const prevKey = current()?.key ?? null;
    const nextChannels = syncActiveChannelsForItem(c);
    closeAllPopovers();
    if (prevKey !== c.key) {
      // Opening another conversation ends a hand-made "chưa đọc" of the previous one.
      manualUnreadKey = null;
      dismiss();
      clearStagedAttachments();
      clearMediaCache();
      replyingTo.set(null);
      threadSearchOpen.set(false);
      threadSearchQuery.set("");
      threadMatchIndex.set(0);
      highlightedMessageId.set(null);
      if (highlightTimer !== null) { clearTimeout(highlightTimer); highlightTimer = null; }
      jumpEpoch += 1;
      galleryOpen.set(false);
      galleryFallback.set(null);
      closeVideoViewer();
      memberProfile.set(null);
      fbSelectedTag.set(null);
      emailSubject.set("");
      emailCc.set("");
      emailSubjectDirty.set(false);
      resetEmailReaderState();
      const initialTarget = resolveComposerTargetForActiveKeys(c.replyTargets, null, nextChannels);
      selectedTargetId.set(initialTarget?.conversationId ?? null);
      // The members and the picked @mentions belong to the group that was open, never to this one.
      mentionMembers.set([]);
      pickedMentions.set([]);
      mentionMembersFor = null;
      // The server paging state belongs to the group that was open, never to this one.
      zaloEpoch += 1;
      zaloServerCursor = null;
      zaloServerIsOld = false;
      zaloServerBusy = false;
      zaloHasMore.set(false);
      zaloLoadingMore.set(false);
    } else {
      syncComposerTarget(c, nextChannels);
    }
    current.set(c);
    isAtBottom.set(true);
    unreadBelowCount.set(0);
    if (prevKey !== c.key && isGroupConversation(c) && activeMentionQuery(draft()) !== null) void loadMentionMembers();
    void loadTimeline(c, nextChannels);
    void loadPins(c);
    if (prevKey !== c.key) void autoSyncZaloGroup(c);
  };


  // ---- RS #426: pin, mute, mark unread, multi-select (v2 parity) ----

  /** The fresher copy of a conversation: the inbox row or the open one (a row object handed around may be stale). */
  const latestOf = (c: InboxItem): InboxItem => {
    const cur = current();
    if (cur && cur.key === c.key) return cur;
    return inbox.items().find((r) => r.key === c.key) ?? c;
  };
  /** Applies `f` to the rows with these keys in the list and to the open conversation. */
  const patchRows = (keys: ReadonlySet<string>, f: (r: InboxItem) => InboxItem) => {
    inbox.patch((rows) => rows.map((r) => (keys.has(r.key) ? f(r) : r)));
    const cur = current();
    if (cur && keys.has(cur.key)) current.set(f(cur));
  };

  const togglePinConversation = async (row: InboxItem) => {
    const c = latestOf(row);
    const next = c.isPinned !== true;
    const keys = new Set([c.key]);
    patchRows(keys, (r) => ({ ...r, isPinned: next, pinnedAt: next ? new Date().toISOString() : null }));
    try {
      await setPinned(c, next);
      notify(next ? "Đã ghim hội thoại." : "Đã bỏ ghim hội thoại.", "success");
      void refreshInbox();
    } catch (e) {
      patchRows(keys, (r) => ({ ...r, isPinned: c.isPinned === true, pinnedAt: c.pinnedAt ?? null }));
      report(e, { retry: () => { void togglePinConversation(c); } });
    }
  };

  const toggleMuteConversation = async (row: InboxItem) => {
    const c = latestOf(row);
    const next = c.isMuted !== true;
    const keys = new Set([c.key]);
    patchRows(keys, (r) => ({ ...r, isMuted: next, mutedUntil: null }));
    try {
      const res = await setMuted(c, next);
      patchRows(keys, (r) => ({ ...r, isMuted: res.isMuted, mutedUntil: res.mutedUntil }));
      for (const id of itemConversationIds(c)) rememberConversationMute(id, res.isMuted, res.mutedUntil);
      notify(next ? "Đã tắt thông báo hội thoại." : "Đã bật lại thông báo hội thoại.", "success");
    } catch (e) {
      patchRows(keys, (r) => ({ ...r, isMuted: c.isMuted === true, mutedUntil: c.mutedUntil ?? null }));
      report(e, { retry: () => { void toggleMuteConversation(c); } });
    }
  };

  /** "Đánh dấu chưa đọc" on a read conversation, "Đánh dấu đã đọc" on an unread one. */
  const toggleUnreadConversation = (row: InboxItem) => {
    const c = latestOf(row);
    if (c.unreadCount > 0) markRead(c, true);
    else markUnreadManually(c);
  };

  const toggleSelected = (key: string) => {
    const next = new Set(selectedKeys());
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selectedKeys.set(next);
  };
  const selectedItems = computed(() => inbox.items().filter((r) => selectedKeys().has(r.key)));
  const selectedCount = computed(() => selectedItems().length);
  const allSelected = computed(() => inbox.items().length > 0 && selectedCount() === inbox.items().length);
  const toggleSelectAll = () => {
    selectedKeys.set(allSelected() ? new Set() : new Set(inbox.items().map((r) => r.key)));
  };
  const exitSelectMode = () => {
    selectMode.set(false);
    selectedKeys.set(new Set());
  };
  const toggleSelectMode = () => {
    if (selectMode()) exitSelectMode();
    else {
      closeAllPopovers();
      selectMode.set(true);
    }
  };
  const onInboxRowPress = (row: InboxItem) => {
    if (selectMode()) toggleSelected(row.key);
    else choose(row);
  };

  const batchReadSelected = async () => {
    const items = selectedItems();
    if (items.length === 0 || batchBusy()) return;
    batchBusy.set(true);
    patchRows(new Set(items.map((r) => r.key)), withoutUnread);
    try {
      const res = await batchRead(items);
      notify(`Đã đánh dấu đã đọc ${res.count} hội thoại.`, "success");
      exitSelectMode();
    } catch (e) {
      report(e, { retry: () => { void batchReadSelected(); } });
      void refreshInbox();
    } finally {
      batchBusy.set(false);
    }
  };

  /** Every selected one is pinned: unpin them; otherwise pin them all. */
  const batchPinSelected = async () => {
    const items = selectedItems();
    if (items.length === 0 || batchBusy()) return;
    const next = !items.every((r) => r.isPinned === true);
    batchBusy.set(true);
    const keys = new Set(items.map((r) => r.key));
    patchRows(keys, (r) => ({ ...r, isPinned: next, pinnedAt: next ? new Date().toISOString() : null }));
    try {
      const res = await batchPin(items, next);
      notify(next ? `Đã ghim ${res.count} hội thoại.` : `Đã bỏ ghim ${res.count} hội thoại.`, "success");
      exitSelectMode();
      void refreshInbox();
    } catch (e) {
      report(e, { retry: () => { void batchPinSelected(); } });
      void refreshInbox();
    } finally {
      batchBusy.set(false);
    }
  };

  const askBatchDelete = () => {
    const items = selectedItems();
    if (items.length === 0) return;
    batchDeleteItems.set(items);
    deleteConvOpen.set(true);
  };

  const pinnedRows = computed(() => inbox.items().filter((r) => r.isPinned === true));
  /** The strip shows the pinned ones above the list (RS #488: the "Đã ghim" chip is gone, this section covers it). */
  const stripShown = computed(() => pinnedRows().length > 0);
  const listRows = computed(() => (stripShown() ? inbox.items().filter((r) => r.isPinned !== true) : inbox.items()));
  /**
   * RS #488 N4: ONE pass over the loaded rows per list change, shared by the channel menu (its options) and the dimming
   * of the channels that have nothing yet. `seen` holds the raw channel keys of every row and reply target.
   */
  const rowChannels = computed(() => {
    const seen: string[] = [];
    for (const r of inbox.items()) {
      for (const b of r.channels ?? []) seen.push(b.channel);
      for (const t of r.replyTargets) seen.push(t.channel);
    }
    return seen;
  });
  /** The channel chips: Telegram only shows when a real Telegram account or conversation exists. */
  const channelChips = computed(() =>
    visibleChannels([...channels(), ...rowChannels(), ...counts().present, ...configured()])
      .filter((c): c is { id: FilterableChannelId; label: string } => c.id !== "all"),
  );
  /** RS #570: per-account unread counts via dedicated helper (keeps `inboxCounts()` shape identical to `rsale-rul-worker`). */
  const accountUnreadMap = computed<Record<number, number>>(() =>
    inboxAccountUnreadCounts(inbox.items() as unknown as InboxRow[], heldReadKey()),
  );
  /** RS #570: accounts grouped by normalized channel id for the 2-level `InboxChannelFilter` popover. */
  const filterAccountsByChannel = computed<Record<string, AccountFilterOption[]>>(() => {
    const unreadByAcc = accountUnreadMap();
    const out: Record<string, AccountFilterOption[]> = {};
    for (const acc of sortAccountsByChannelGroup(managedAccounts().filter((a) => a.enabled !== false))) {
      const ch = normalizeChannelKey(acc.channel);
      if (ch === "other") continue;
      const list = (out[ch] ??= []);
      list.push({
        id: acc.id,
        channel: ch,
        nickname: accountNickname(acc),
        colorTag: acc.colorTag,
        unread: unreadByAcc[acc.id] ?? 0,
      });
    }
    return out;
  });
  /**
   * RS #517 N3: the platforms the inbox is really narrowed to. Ticking every platform ("Chọn tất cả") is no filter: this is
   * empty then, so the list, the counts, the chip and the "filtered" empty state all read as unfiltered (the checkboxes
   * keep the raw `channels()`).
   */
  const effectiveChannels = computed((): readonly FilterableChannelId[] => {
    // RS #522: "Chọn tất cả" is a mode, not a list frozen at click time: never a filter, whatever platforms appear later.
    if (allPlatforms()) return [];
    const raw = channels();
    const chips = channelChips();
    return raw.length > 0 && accountIds().length === 0 && chips.length > 0 && chips.every((c) => raw.includes(c.id)) ? [] : raw;
  });
  /**
   * RS #522: what the menu shows as ticked: every platform now listed while "Chọn tất cả" is on (a platform that appears
   * later is ticked too), else the raw choice.
   */
  const tickedChannels = computed((): readonly FilterableChannelId[] =>
    allPlatforms() ? channelChips().map((c) => c.id) : channels(),
  );
  /** A channel with no account set up and no conversation stays listed but dimmed (capability, RS #488). */
  const channelEnabled = (id: FilterableChannelId): boolean => {
    if (channels().includes(id) || configured().has(id) || counts().present.includes(id)) return true;
    return rowChannels().some((k) => normalizeChannelKey(k) === id);
  };

  /**
   * RS #488 N3: exact tab/channel counts from ONE worker read of the whole inbox (`Conversations.inboxCounts`: unread,
   * waiting and unread per channel, not the first 200 rows), plus the accounts that decide which channels are dimmed.
   * Debounced after every inbox change, so a burst of events costs one read. Decoration only: a failure keeps old numbers.
   */
  let countsTimer: ReturnType<typeof setTimeout> | null = null;
  let countsSeq = 0;
  const refreshCounts = async () => {
    const seq = ++countsSeq;
    try {
      await startCore();
      await loadInboxChannels();
      const only = [...effectiveChannels()];
      const onlyAccs = [...effectiveAccountIds()];
      const [next, narrowed, direct, facebook, smtp] = await Promise.all([
        // The open conversation held read counts as read here too (the same `guardUnread` rule as the list): no +1 flash.
        Conversations.inboxCounts(heldReadKey()) as Promise<InboxCounts>,
        // RS #510 + #570: the tab badges for the chosen platforms / specific accounts.
        only.length > 0 || onlyAccs.length > 0
          ? (Conversations.inboxCounts(heldReadKey(), only, onlyAccs) as Promise<InboxCounts>)
          : Promise.resolve(null),
        (Conversations.directChatAccounts() as Promise<DirectChatAccount[]>).catch(() => [] as DirectChatAccount[]),
        (Facebook.accounts() as Promise<unknown[]>).catch(() => [] as unknown[]),
        (Templates.smtpAccounts() as Promise<unknown[]>).catch(() => [] as unknown[]),
      ]);
      if (seq !== countsSeq) return;
      counts.set(next);
      filteredCounts.set(narrowed === null ? null : { forKey: `${only.join(",")}|${onlyAccs.join(",")}`, counts: narrowed });
      inboxUnreadTotal.set(next.unread);
      configured.set(configuredChannels({ direct, facebook, smtp }));
    } catch {
      /* the badges are decoration: the list itself reports its own failures */
    }
  };
  // RS #510: a new platform choice recounts at once (the tab badges must not wait for the debounce).
  // RS #517 N2: not at mount: the debounced effect below already counts once when the inbox loads (two reads at start).
  // The effect also reruns when what feeds `effectiveChannels` changes without the platforms changing (the saved choice
  // landing as an equal list, the counts that feed `channelChips`): only a changed key recounts, and never at mount.
  let countsKey: string | null = null;
  effect(() => {
    const key = channelsKey();
    const before = countsKey;
    countsKey = key;
    if (before === null || before === key) return;
    void refreshCounts();
  });
  effect(() => {
    inbox.items();
    inbox.ready();
    if (countsTimer !== null) clearTimeout(countsTimer);
    countsTimer = setTimeout(() => { countsTimer = null; void refreshCounts(); }, 400);
  });
  cleanup(() => { if (countsTimer !== null) clearTimeout(countsTimer); countsSeq += 1; });

  /** A failed outbound message: send its text again (a message with a file asks the user to attach it again). */
  const retryFailedMessage = async (m: Message) => {
    const c = current();
    const t = activeTarget();
    const text = (m.textContent ?? "").trim();
    if (!c || !t) return;
    if ((m.attachments?.length ?? 0) > 0 || text === "") {
      if (text !== "") {
        draft.set(text);
        focusComposer({ expectedKey: c.key });
      }
      notify("Tin có tệp đính kèm: đính kèm lại tệp rồi gửi.", "warning");
      return;
    }
    try {
      await ConversationActions.sendMessage({
        conversationId: m.conversationId ?? t.conversationId,
        channelAccountId: m.channelAccountId ?? t.channelAccountId,
        text,
      });
      scrollToBottom(true);
      await refreshTimeline(c);
    } catch (e) {
      report(e, { say: SEND_SAYS, retry: () => { void retryFailedMessage(m); } });
    }
  };

  // ---- Inline Media & Lightbox handlers ----

  const findAttachmentWithChannel = (attId: number): { att: ConversationAttachment; channel: string | null } | null => {
    for (const m of messages()) {
      for (const a of m.attachments ?? []) {
        if (a.id === attId) return { att: a, channel: m.channel ?? null };
      }
    }
    return null;
  };

  const findAttachmentById = (attId: number): ConversationAttachment | null =>
    findAttachmentWithChannel(attId)?.att ?? null;

  const singleChannelOf = (): string | null => {
    const c = current();
    const chs = c?.channels ?? [];
    if (chs.length === 1) return chs[0]?.channel ?? null;
    if (chs.length === 0) return activeTarget()?.channel ?? null;
    return null;
  };

  const ensureAttachmentMedia = (att: ConversationAttachment) => {
    mediaCache.ensure(att.id, att.localPath ?? null, att.mimeType ?? null);
  };

  /** Lightbox loader: reuse the bubble cache when it already holds the photo, else load into the small gallery cache. */
  const ensureGalleryMediaById = (attId: number) => {
    if (mediaCache.get(attId)) {
      mediaCache.touch(attId);
      return;
    }
    const att = findAttachmentById(attId);
    galleryMediaCache.ensure(attId, att?.localPath ?? null, att?.mimeType ?? null);
  };

  /** RS #526 / #553: closes the video viewer and drops any in-flight download/stream; a late answer is ignored. */
  function closeVideoViewer() {
    videoViewToken += 1;
    videoViewOpen.set(false);
    videoViewItem.set(null);
    videoViewSrc.set("");
    videoViewIsStream.set(false);
    videoViewError.set("");
    videoViewAtt = null;
    videoViewChannel = null;
    videoViewLocalPath = null;
  }

  /**
   * Fetches the video into the spool and hands the viewer its validated `file://`, or opens a loopback HTTP Range
   * stream for large Telegram videos (up to 2 GiB, RS #553). RS #529: an incoming WhatsApp video (E2E) goes through
   * the WhatsApp worker; any other channel goes through the media worker (SSRF-guarded download).
   */
  const loadVideoFile = async (att: ConversationAttachment, channel: string | null) => {
    const token = (videoViewToken += 1);
    videoViewStatus.set("loading");
    videoViewSrc.set("");
    videoViewIsStream.set(false);
    videoViewError.set("");
    videoViewLocalPath = null;
    const resolvedChannel = channel ?? singleChannelOf();
    const whatsapp = isWhatsappMediaAttachment(att, resolvedChannel);
    const telegram = !whatsapp && isTelegramMediaChannel(resolvedChannel);
    try {
      if (telegram) {
        const file = await streamTelegramVideo(
          att.id,
          await coreDataDir(),
          realMediaDeps(),
          att.localPath ?? null,
        );
        if (token !== videoViewToken) return;
        videoViewLocalPath = file.localPath;
        videoViewIsStream.set(file.isStream);
        if (videoViewAtt && videoViewAtt.id === att.id) {
          videoViewAtt = {
            ...videoViewAtt,
            localPath: file.localPath ?? videoViewAtt.localPath,
            mimeType: file.mimeType ?? videoViewAtt.mimeType,
            sizeBytes: file.sizeBytes > 0 ? file.sizeBytes : videoViewAtt.sizeBytes,
          };
        }
        if (file.localPath && att.localPath !== file.localPath) {
          cacheAttachmentLocalPath(att.id, file.localPath, file.mimeType);
        }
        if (file.sizeBytes > 0) {
          const curItem = videoViewItem();
          if (curItem && curItem.attachmentId === att.id && !curItem.sizeBytes) {
            videoViewItem.set({ ...curItem, sizeBytes: file.sizeBytes });
          }
        }
        videoViewSrc.set(file.fileUrl);
        videoViewStatus.set("ready");
        return;
      }
      const file = await attachmentVideoFile(
        att.id,
        await coreDataDir(),
        realMediaDeps(),
        att.localPath ?? null,
        whatsapp,
        false,
      );
      if (token !== videoViewToken) return;
      videoViewLocalPath = file.localPath;
      if (videoViewAtt && videoViewAtt.id === att.id) {
        videoViewAtt = { ...videoViewAtt, localPath: file.localPath, mimeType: file.mimeType ?? videoViewAtt.mimeType };
      }
      if (file.localPath && att.localPath !== file.localPath) {
        cacheAttachmentLocalPath(att.id, file.localPath, file.mimeType);
      }
      videoViewSrc.set(file.fileUrl);
      videoViewStatus.set("ready");
    } catch (e) {
      if (token !== videoViewToken) return;
      const code = (e as { code?: unknown } | null)?.code;
      // RS #529 / #543: WhatsApp (`GapError`) and Telegram (`CoreError` from `mapTelegramError`) carry Vietnamese `userMessage: true`.
      const shown =
        (e instanceof GapError && e.userMessage) || (e instanceof CoreError && e.userMessage === true)
          ? e.message
          : "";
      videoViewError.set(
        shown !== ""
          ? shown
          : code === "not_found"
            ? "Video này chưa có bản tải về để phát. Có thể tệp đã hết hạn trên máy chủ của kênh."
            : "Không tải được video. Kiểm tra kết nối mạng rồi bấm Thử lại.",
      );
      videoViewStatus.set("error");
    }
  };

  const openVideo = (messageId: number, att: ConversationAttachment) => {
    closeAllPopovers();
    const msg = messages().find((m) => m.id === messageId);
    const channel = msg?.channel ?? singleChannelOf();
    const meta = videoMetaOf(att, msg?.content ?? null);
    const poster = safeMediaUrl(att.thumbnailUrl);
    const directPoster = poster !== null && poster !== safeMediaUrl(att.remoteUrl) ? poster : null;
    const resolvedPoster = resolvedThumbs()[att.id]?.dataUrl ?? null;
    videoViewAtt = att;
    videoViewChannel = channel;
    videoViewLocalPath = null;
    videoViewItem.set({
      attachmentId: att.id,
      fileName: att.fileName || "Video",
      timestamp: msg?.occurredAt ?? null,
      posterUrl: directPoster ?? resolvedPoster,
      durationSeconds: meta.durationSeconds,
      sizeBytes: meta.sizeBytes,
      blockedReason: null,
    });
    videoViewOpen.set(true);
    void loadVideoFile(att, channel);
  };

  const retryAttachmentMedia = (att: ConversationAttachment) => {
    mediaCache.retry(att.id, att.localPath ?? null, att.mimeType ?? null);
  };

  const openGallery = (messageId: number, att: ConversationAttachment, src: string, localPath?: string | null) => {
    closeAllPopovers();
    // RS #451: pick the target slide first, then load only when that slide really needs a sharper copy. A photo that
    // already has a data URL, a `file://` copy or a valid sharp `remoteUrl` is shown as is: no background load swaps
    // `src` under the viewer (the "loads twice" the first open used to show).
    const list = collectGalleryImages(messages(), galleryMedia());
    const targetKey = `${messageId}-${att.id}`;
    const idx = list.findIndex((item) => item.key === targetKey);
    const rawThumb = safeMediaUrl(att.thumbnailUrl);
    const thumbnailSrc = isWhatsappMediaUrl(rawThumb) ? null : rawThumb;
    const remoteSrc = safeMediaUrl(att.remoteUrl);
    const directRemoteSrc = isWhatsappMediaUrl(remoteSrc) ? null : remoteSrc;
    const msg = messages().find((m) => m.id === messageId);
    const ch = msg?.channel ?? singleChannelOf();
    const requiresWorkerDecrypt = isWhatsappMediaAttachment(att, ch) || isTelegramMediaChannel(ch);
    const path = localPath ?? att.localPath ?? null;
    const safeInitialSrc = isWhatsappMediaUrl(src) ? "" : src;
    const cachedSrc = galleryMedia()[att.id]?.dataUrl ?? null;
    const fallbackSrc = cachedSrc ?? (safeInitialSrc !== "" ? safeInitialSrc : directRemoteSrc ?? thumbnailSrc ?? "");
    const fallback: GalleryImageItem | null =
      idx >= 0
        ? null
        : {
            key: targetKey,
            attachmentId: att.id,
            messageId,
            src: fallbackSrc,
            thumbnailSrc,
            needsFullMedia:
              cachedSrc === null &&
              directRemoteSrc === null &&
              (!!path || requiresWorkerDecrypt) &&
              (fallbackSrc === "" || (thumbnailSrc !== null && fallbackSrc === thumbnailSrc)),
            localPath: path,
            remoteUrl: remoteSrc,
            fileName: att.fileName ?? `anh-${att.id}.jpg`,
            caption: null,
            timestamp: msg?.occurredAt ?? null,
          };
    const target = idx >= 0 ? list[idx] : fallback;
    if (att.id > 0) {
      if (mediaCache.get(att.id)) {
        mediaCache.touch(att.id);
      } else if (target !== null && target !== undefined && (target.src === "" || target.needsFullMedia)) {
        galleryMediaCache.ensure(att.id, path, att.mimeType ?? null);
      }
    }
    galleryFallback.set(fallback);
    galleryIndex.set(idx >= 0 ? idx : list.length);
    galleryOpen.set(true);
  };

  // ---- Group member profile modal enrichment (Zalo, WhatsApp, Messenger) ----

  const matchGroupMember = (
    target: GroupMemberProfileTarget,
    rows: readonly GroupMemberDetail[],
  ): GroupMemberDetail | null => {
    if (target.identityId !== null) {
      const byId = rows.find((m) => m.identity_id === target.identityId);
      if (byId) return byId;
    }
    if (target.externalId) {
      const ext = target.externalId.trim().toLowerCase();
      const byExt = rows.find((m) => (m.external_id ?? "").trim().toLowerCase() === ext);
      if (byExt) return byExt;
    }
    const name = target.displayName.trim().toLowerCase();
    if (name !== "") {
      const byName = rows.find((m) => m.display_name.trim().toLowerCase() === name);
      if (byName) return byName;
    }
    return null;
  };

  const enrichMemberTarget = (
    base: GroupMemberProfileTarget,
    rows: readonly GroupMemberDetail[],
  ): GroupMemberProfileTarget => {
    const matched = matchGroupMember(base, rows);
    const participant =
      current()?.participants?.find(
        (p) =>
          (base.identityId !== null && p.identityId === base.identityId) ||
          (base.externalId !== null && (p.externalId ?? "").trim() === base.externalId.trim()) ||
          (base.displayName.trim() !== "" &&
            (p.displayName ?? "").trim().toLowerCase() === base.displayName.trim().toLowerCase()),
      ) ?? null;

    return {
      ...base,
      identityId: base.identityId ?? matched?.identity_id ?? participant?.identityId ?? null,
      externalId: base.externalId ?? matched?.external_id ?? participant?.externalId ?? null,
      displayName: base.displayName || matched?.display_name || participant?.displayName || "Thành viên",
      avatarUrl: base.avatarUrl ?? matched?.avatar_url ?? participant?.avatarUrl ?? null,
      participantRole: base.participantRole ?? matched?.participant_role ?? participant?.participantRole ?? null,
      leadId: matched ? matched.lead_id : (base.leadId ?? null),
      leadName: matched ? matched.lead_name : (base.leadName ?? null),
    };
  };

  const openMemberProfile = (clicked: GroupMemberProfileTarget) => {
    const convId =
      clicked.conversationId > 0
        ? clicked.conversationId
        : (activeTarget()?.conversationId ?? current()?.conversationId ?? 0);
    const ch = clicked.channel || activeTarget()?.channel || current()?.channels?.[0]?.channel || "";
    const base: GroupMemberProfileTarget = {
      ...clicked,
      conversationId: convId,
      channel: ch,
      accountId: clicked.accountId ?? activeTarget()?.channelAccountId ?? null,
    };
    const cachedRows = mentionMembersFor === convId ? mentionMembers() : [];
    memberProfile.set(enrichMemberTarget(base, cachedRows));
  };

  const cacheAttachmentLocalPath = (attId: number, localPath: string, mimeType?: string | null) => {
    if (!localPath) return;
    const cur = messages();
    if (!cur.some((m) => (m.attachments ?? []).some((a) => a.id === attId && a.localPath !== localPath))) return;
    messages.set(
      cur.map((m) =>
        (m.attachments ?? []).some((a) => a.id === attId)
          ? {
              ...m,
              attachments: (m.attachments ?? []).map((a) =>
                a.id === attId
                  ? { ...a, localPath, mimeType: a.mimeType ?? mimeType ?? undefined }
                  : a,
              ),
            }
          : m,
      ),
    );
  };

  /** What the screen already knows about an attachment (a bubble, the info drawer, the lightbox): the rest comes from the core. */
  interface KnownAttachment {
    attachmentId: number | null;
    localPath?: string | null;
    fileName?: string | null;
    mimeType?: string | null;
    sizeBytes?: number | null;
    /** RS #529: true for WhatsApp E2E attachments; forbids ever falling back to unencrypted `downloadAttachment`. */
    whatsapp?: boolean;
    /** RS #499 (M4): true for Telegram attachments; routes downloads to `rsale-tg-worker`, never `rsale-media-worker`. */
    telegram?: boolean;
  }

  const knownAttachmentSizeBytes = (known: KnownAttachment): number => {
    if (typeof known.sizeBytes === "number" && Number.isFinite(known.sizeBytes) && known.sizeBytes > 0) {
      return known.sizeBytes;
    }
    const id = known.attachmentId;
    if (id && id > 0) {
      const found = findAttachmentById(id);
      if (typeof found?.sizeBytes === "number" && found.sizeBytes > 0) return found.sizeBytes;
      const viewer = videoViewItem();
      if (viewer && viewer.attachmentId === id && typeof viewer.sizeBytes === "number" && viewer.sizeBytes > 0) {
        return viewer.sizeBytes;
      }
    }
    return 0;
  };

  const isKnownWhatsapp = (known: KnownAttachment): boolean => {
    if (known.whatsapp === true) return true;
    const found = known.attachmentId && known.attachmentId > 0 ? findAttachmentWithChannel(known.attachmentId) : null;
    return isWhatsappMediaAttachment(found?.att ?? null, found?.channel ?? singleChannelOf());
  };

  const isKnownTelegram = (known: KnownAttachment): boolean => {
    if (known.telegram === true) return true;
    const found = known.attachmentId && known.attachmentId > 0 ? findAttachmentWithChannel(known.attachmentId) : null;
    return isTelegramMediaChannel(found?.channel ?? singleChannelOf());
  };

  /** Fills `localPath`, `fileName` and `mimeType` from the resolved media, the loaded timeline and, last, the channel's downloader. */
  const completeAttachment = async (
    known: KnownAttachment,
  ): Promise<DownloadedAttachment & { downloaded: boolean; error?: GapError }> => {
    const id = known.attachmentId;
    const found = id && id > 0 ? findAttachmentWithChannel(id) : null;
    const loaded = found?.att ?? null;
    const resolvedPath = id ? (resolvedMedia()[id]?.localPath ?? null) : null;
    let localPath = known.localPath ?? resolvedPath ?? loaded?.localPath ?? null;
    let fileName = known.fileName ?? loaded?.fileName ?? null;
    let mimeType = known.mimeType ?? loaded?.mimeType ?? null;
    let downloaded = false;
    const whatsapp = isKnownWhatsapp(known);
    if (whatsapp) {
      // RS #529 (Alice B1/B2): never call plain `downloadAttachment` for WhatsApp E2E attachments (it would download
      // raw ciphertext and overwrite `message_attachments.local_path` in the DB). Decrypt through the WhatsApp worker
      // (`conversationNetwork.downloadWhatsappMedia`) whenever no local spool copy is known yet.
      if (!localPath && id && id > 0) {
        try {
          const dl = await downloadWhatsappMedia(id, realMediaDeps());
          downloaded = true;
          localPath = dl.localPath;
          mimeType = mimeType ?? dl.mimeType ?? null;
          cacheAttachmentLocalPath(id, dl.localPath, dl.mimeType);
        } catch (e) {
          return { localPath: undefined, fileName, mimeType, downloaded: false, error: whatsappMediaError(e) };
        }
      }
      return { localPath: localPath ?? undefined, fileName, mimeType, downloaded };
    }
    const telegram = isKnownTelegram(known);
    if (telegram) {
      // RS #499 (M4): Telegram media downloads go exclusively through `rsale-tg-worker` into `attachments-spool`.
      if (!localPath && id && id > 0) {
        try {
          const dl = await downloadTelegramMedia(id, realMediaDeps());
          downloaded = true;
          localPath = dl.localPath;
          fileName = fileName ?? dl.fileName ?? null;
          mimeType = mimeType ?? dl.mimeType ?? null;
          cacheAttachmentLocalPath(id, dl.localPath, dl.mimeType);
        } catch (e) {
          const err =
            e instanceof GapError
              ? e
              : new GapError(
                  "unavailable",
                  (e as { userMessage?: unknown; message?: unknown } | null)?.userMessage === true &&
                    typeof (e as { message?: unknown }).message === "string"
                    ? ((e as { message: string }).message)
                    : "Không tải được tệp Telegram. Kiểm tra kết nối rồi thử lại.",
                  true,
                );
          return { localPath: undefined, fileName, mimeType, downloaded: false, error: err };
        }
      }
      return { localPath: localPath ?? undefined, fileName, mimeType, downloaded };
    }
    if ((!localPath || !fileName || !mimeType) && id && id > 0) {
      try {
        const dl = (await ConversationNetwork.downloadAttachment(id)) as DownloadedAttachment | null;
        downloaded = true;
        localPath = localPath ?? dl?.localPath ?? null;
        fileName = fileName ?? dl?.fileName ?? null;
        mimeType = mimeType ?? dl?.mimeType ?? null;
      } catch {
        // Fall through: the caller says what is missing.
      }
    }
    return { localPath: localPath ?? undefined, fileName, mimeType, downloaded };
  };

  const openAttachmentFileById = async (known: KnownAttachment) => {
    const whatsapp = isKnownWhatsapp(known);
    const telegram = !whatsapp && isKnownTelegram(known);
    if (telegram) {
      const id = known.attachmentId;
      const loaded = id && id > 0 ? findAttachmentById(id) : null;
      const resolvedPath = id && id > 0 ? (resolvedMedia()[id]?.localPath ?? null) : null;
      const existingPath = known.localPath ?? resolvedPath ?? loaded?.localPath ?? null;
      if (!existingPath) {
        const size = knownAttachmentSizeBytes(known);
        if (size > TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES) {
          notify("Video vượt quá giới hạn tải về 500 MiB. Hãy xem trực tuyến trong RSale.", "warning");
          return;
        }
        notify("Đang tải tệp Telegram để mở bằng trình phát hệ thống…", "info");
      }
    }
    const info = await completeAttachment(known);
    if (!info.localPath) {
      const msg = info.error?.userMessage ? info.error.message : "Tệp này chưa có bản cục bộ trên máy để mở trực tiếp.";
      notify(msg, "warning");
      return;
    }
    if (known.attachmentId && videoViewAtt?.id === known.attachmentId && videoViewLocalPath === null) {
      videoViewLocalPath = info.localPath;
    }
    const dataDir = await coreDataDir();
    const deps = realDeps();
    try {
      await openAttachmentFile(info.localPath, dataDir, deps, {
        attachmentId: known.attachmentId,
        fileName: info.fileName,
        mimeType: info.mimeType,
      });
    } catch (e) {
      // RS #553: files > 8 MiB (NSH writeFile cap) that already carry a real non-`.dat` extension inside `attachments-spool`
      // (such as `tg_att_<id>.mp4`) can be opened directly via the validated spool path without copying through JS.
      if (
        e instanceof GapError &&
        e.message.includes("8 MiB") &&
        !info.localPath.toLowerCase().endsWith(".dat")
      ) {
        try {
          await openAttachmentFile(info.localPath, dataDir, deps);
          return;
        } catch (directErr) {
          report(directErr);
          return;
        }
      }
      // RS #529 (Alice B2): a stale/evicted WhatsApp spool path re-decrypts once via `downloadWhatsappMedia`, never `downloadAttachment`.
      if (
        isKnownWhatsapp(known) &&
        !info.downloaded &&
        known.attachmentId &&
        known.attachmentId > 0 &&
        e instanceof GapError &&
        e.code === "not_found"
      ) {
        try {
          const dl = await downloadWhatsappMedia(known.attachmentId, realMediaDeps());
          cacheAttachmentLocalPath(known.attachmentId, dl.localPath, dl.mimeType);
          await openAttachmentFile(dl.localPath, dataDir, deps, {
            attachmentId: known.attachmentId,
            fileName: info.fileName,
            mimeType: info.mimeType ?? dl.mimeType,
          });
          return;
        } catch (re) {
          report(re);
          return;
        }
      }
      // RS #499 (M4): a stale/evicted Telegram spool path re-downloads once via `rsale-tg-worker`, never `rsale-media-worker`.
      if (
        !isKnownWhatsapp(known) &&
        isKnownTelegram(known) &&
        !info.downloaded &&
        known.attachmentId &&
        known.attachmentId > 0 &&
        e instanceof GapError &&
        e.code === "not_found"
      ) {
        try {
          const dl = await downloadTelegramMedia(known.attachmentId, realMediaDeps());
          cacheAttachmentLocalPath(known.attachmentId, dl.localPath, dl.mimeType);
          await openAttachmentFile(dl.localPath, dataDir, deps, {
            attachmentId: known.attachmentId,
            fileName: info.fileName ?? dl.fileName,
            mimeType: info.mimeType ?? dl.mimeType,
          });
          return;
        } catch (re) {
          report(re);
          return;
        }
      }
      report(e);
    }
  };

  const saveAttachmentById = async (known: KnownAttachment) => {
    const attachmentId = known.attachmentId;
    if (!attachmentId || attachmentId <= 0) {
      notify("Tệp này chưa có mã đính kèm để lưu về máy.", "warning");
      return;
    }
    const found = findAttachmentWithChannel(attachmentId);
    const loaded = found?.att ?? null;
    const whatsapp = isKnownWhatsapp(known);
    const telegram = !whatsapp && isKnownTelegram(known);
    const knownPath = known.localPath ?? resolvedMedia()[attachmentId]?.localPath ?? loaded?.localPath ?? null;
    const fileName = known.fileName ?? loaded?.fileName ?? null;
    const mimeType = known.mimeType ?? loaded?.mimeType ?? null;
    try {
      const dataDir = await coreDataDir();
      if (whatsapp) {
        // RS #529 (Alice B1/B2): never call plain `downloadAttachment` on WhatsApp E2E media; save from an
        // already-decrypted spool file when present, or decrypt through `downloadWhatsappMedia` when missing/stale.
        if (knownPath) {
          try {
            const res = await saveAttachmentAs(attachmentId, { localPath: knownPath, fileName, mimeType }, dataDir);
            notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
            return;
          } catch (err) {
            if (err instanceof GapError && err.message.includes("8 MiB")) throw err;
            if (!(err instanceof GapError && err.code === "not_found")) throw err;
          }
        }
        const dl = await downloadWhatsappMedia(attachmentId, realMediaDeps());
        cacheAttachmentLocalPath(attachmentId, dl.localPath, dl.mimeType);
        const res = await saveAttachmentAs(
          attachmentId,
          { localPath: dl.localPath, fileName, mimeType: mimeType ?? dl.mimeType },
          dataDir,
        );
        notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
        return;
      }
      if (telegram) {
        // RS #499 (M4) / #553: save from an already-downloaded spool file when present, else download via `rsale-tg-worker` (<= 500 MiB).
        if (knownPath) {
          try {
            const res = await saveAttachmentAs(attachmentId, { localPath: knownPath, fileName, mimeType }, dataDir);
            notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
            return;
          } catch (err) {
            if (err instanceof GapError && err.message.includes("8 MiB")) {
              notify("Tệp vượt quá giới hạn sao chép 8 MiB vào thư mục xuất; bản tải cục bộ đã sẵn sàng để mở bằng trình phát hệ thống.", "warning");
              return;
            }
            if (!(err instanceof GapError && err.code === "not_found")) throw err;
          }
        }
        const size = knownAttachmentSizeBytes(known);
        if (size > TELEGRAM_MAX_LOCAL_DOWNLOAD_BYTES) {
          notify("Video vượt quá giới hạn tải lưu 500 MiB. Hãy xem trực tuyến trong RSale.", "warning");
          return;
        }
        notify("Đang tải tệp Telegram để lưu về máy…", "info");
        const dl = await downloadTelegramMedia(attachmentId, realMediaDeps());
        cacheAttachmentLocalPath(attachmentId, dl.localPath, dl.mimeType);
        if (videoViewAtt?.id === attachmentId) {
          videoViewLocalPath = dl.localPath;
        }
        try {
          const res = await saveAttachmentAs(
            attachmentId,
            { localPath: dl.localPath, fileName: fileName ?? dl.fileName, mimeType: mimeType ?? dl.mimeType },
            dataDir,
          );
          notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
        } catch (err) {
          if (err instanceof GapError && err.message.includes("8 MiB")) {
            notify("Tệp vượt quá giới hạn sao chép 8 MiB vào thư mục xuất; bản tải cục bộ đã sẵn sàng để mở bằng trình phát hệ thống.", "warning");
            return;
          }
          throw err;
        }
        return;
      }
      if (knownPath) {
        try {
          const res = await saveAttachmentAs(attachmentId, { localPath: knownPath, fileName, mimeType }, dataDir);
          notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
          return;
        } catch (err) {
          if (err instanceof GapError && err.message.includes("8 MiB")) throw err;
          // Stale or non-spool path on a non-WhatsApp attachment: fall through to downloadAttachment.
        }
      }
      const downloaded = (await ConversationNetwork.downloadAttachment(attachmentId)) as DownloadedAttachment | null;
      const source: DownloadedAttachment = {
        ...(downloaded ?? {}),
        localPath: downloaded?.localPath ?? knownPath ?? undefined,
        fileName: downloaded?.fileName ?? fileName,
        mimeType: downloaded?.mimeType ?? mimeType,
      };
      const res = await saveAttachmentAs(attachmentId, source, dataDir);
      notify(`Đã lưu tệp tại ${res.savedPath}`, "success");
    } catch (e) {
      const f = report(e, {
        say: { not_found: "Tệp này chưa có bản cục bộ để lưu về máy (chỉ có đường dẫn từ xa)." },
      });
      if (f.code === "not_found") return;
    }
  };

  /** "Mở thư mục chứa tệp" (same for Zalo, WhatsApp, Messenger and Email): save to exports/ once, then show that folder. */
  const openAttachmentFolderById = async (known: KnownAttachment) => {
    const attachmentId = known.attachmentId;
    if (!attachmentId || attachmentId <= 0) {
      notify("Tệp này chưa có mã đính kèm để mở thư mục.", "warning");
      return;
    }
    const info = await completeAttachment(known);
    if (!info.localPath) {
      const msg = info.error?.userMessage ? info.error.message : "Tệp này chưa có bản cục bộ trên máy để mở thư mục.";
      notify(msg, "warning");
      return;
    }
    const dataDir = await coreDataDir();
    const deps = realDeps();
    try {
      const res = await openAttachmentFolder(
        attachmentId,
        { localPath: info.localPath, fileName: info.fileName, mimeType: info.mimeType },
        dataDir,
        deps,
      );
      notify(`Đã mở thư mục chứa tệp: ${res.folderPath}`, "success");
    } catch (e) {
      if (
        isKnownWhatsapp(known) &&
        !info.downloaded &&
        e instanceof GapError &&
        e.code === "not_found"
      ) {
        try {
          const dl = await downloadWhatsappMedia(attachmentId, realMediaDeps());
          cacheAttachmentLocalPath(attachmentId, dl.localPath, dl.mimeType);
          const res = await openAttachmentFolder(
            attachmentId,
            { localPath: dl.localPath, fileName: info.fileName, mimeType: info.mimeType ?? dl.mimeType },
            dataDir,
            deps,
          );
          notify(`Đã mở thư mục chứa tệp: ${res.folderPath}`, "success");
          return;
        } catch (re) {
          report(re, { say: { not_found: "Tệp này chưa có bản cục bộ để mở thư mục." } });
          return;
        }
      }
      if (
        !isKnownWhatsapp(known) &&
        isKnownTelegram(known) &&
        !info.downloaded &&
        e instanceof GapError &&
        e.code === "not_found"
      ) {
        try {
          const dl = await downloadTelegramMedia(attachmentId, realMediaDeps());
          cacheAttachmentLocalPath(attachmentId, dl.localPath, dl.mimeType);
          const res = await openAttachmentFolder(
            attachmentId,
            { localPath: dl.localPath, fileName: info.fileName ?? dl.fileName, mimeType: info.mimeType ?? dl.mimeType },
            dataDir,
            deps,
          );
          notify(`Đã mở thư mục chứa tệp: ${res.folderPath}`, "success");
          return;
        } catch (re) {
          report(re, { say: { not_found: "Tệp này chưa có bản cục bộ để mở thư mục." } });
          return;
        }
      }
      report(e, { say: { not_found: "Tệp này chưa có bản cục bộ để mở thư mục." } });
    }
  };

  // ---- Message interactions ----

  const togglePin = async (m: Message) => {
    const c = current();
    const convId = m.conversationId ?? activeTarget()?.conversationId;
    if (!c || !convId) return;
    const already = pinnedIdSet().has(m.id);
    try {
      if (already) {
        await ConversationActions.unpinMessage({ conversationId: convId, messageId: m.id });
        notify("Đã bỏ ghim tin nhắn.", "success");
      } else {
        await ConversationActions.pinMessage({ conversationId: convId, messageId: m.id, pinnedBy: "Bạn" });
        notify("Đã ghim tin nhắn.", "success");
      }
      await loadPins(c);
    } catch (e) {
      report(e, { retry: () => { void togglePin(m); } });
    }
  };

  const unpinById = async (messageId: number) => {
    const c = current();
    const p = pins().find((row) => row.messageId === messageId);
    const convId = p?.conversationId ?? activeTarget()?.conversationId;
    if (!c || !convId) return;
    try {
      await ConversationActions.unpinMessage({ conversationId: convId, messageId });
      notify("Đã bỏ ghim tin nhắn.", "success");
      await loadPins(c);
    } catch (e) {
      report(e, { retry: () => { void unpinById(messageId); } });
    }
  };

  const toggleReaction = async (m: Message, reactionCode: string, active: boolean) => {
    const c = current();
    try {
      const mutId = `react-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = (await ConversationNetwork.setReaction({
        messageId: m.id,
        conversationId: m.conversationId ?? activeTarget()?.conversationId,
        channel: m.channel ?? activeTarget()?.channel,
        reaction: reactionCode,
        active,
        clientMutationId: mutId,
      })) as { reactions?: ConversationReactionGroup[] } | null;
      if (res && Array.isArray(res.reactions)) {
        const nextReactions = res.reactions;
        messages.set(messages().map((row) => (row.id === m.id ? { ...row, reactions: nextReactions } : row)));
      } else if (c) {
        await refreshTimeline(c);
      }
    } catch (e) {
      report(e, { retry: () => { void toggleReaction(m, reactionCode, active); } });
    }
  };

  const copyMessage = async (m: Message) => {
    const text = isRecalledMessage(m)
      ? ""
      : (m.textContent?.trim() || extractMessageLinkCard(m)?.url || bodyOf(m));
    if (text === "") {
      notify("Tin nhắn này không có nội dung văn bản để sao chép.", "info");
      return;
    }
    try {
      await Clipboard.writeText(text);
      notify("Đã sao chép nội dung tin nhắn.", "success");
    } catch (e) {
      report(e);
    }
  };

  const syncZaloGroupHistory = async () => {
    const c = current();
    const convId = activeTarget()?.conversationId;
    if (!c || !convId || syncingGroup()) return;
    syncingGroup.set(true);
    try {
      const added = (await ConversationNetwork.syncZaloGroupHistory(convId)) as number;
      notify(
        typeof added === "number" && added > 0
          ? `Đã đồng bộ thêm ${added} tin nhắn lịch sử nhóm Zalo.`
          : "Lịch sử nhóm Zalo đã ở trạng thái mới nhất.",
        "success",
      );
      refreshMentionMembers();
      await refreshTimeline(c);
    } catch (e) {
      report(e, { retry: () => { void syncZaloGroupHistory(); } });
    } finally {
      syncingGroup.set(false);
    }
  };

  // ---- Filters & Lead linking ----

  const setTab = (next: InboxTab) => { tab.set(next); selectedKeys.set(new Set()); inboxFailed.set(false); void inbox.reload(); };
  /** RS #510 + #570: any change of the chosen platforms or specific accounts drops batch selection and reloads. */
  const applyChannelScope = (nextChannels: readonly FilterableChannelId[], nextAccIds: readonly number[]) => {
    setInboxChannels(nextChannels, false, nextAccIds);
    selectedKeys.set(new Set());
    inboxFailed.set(false);
    void inbox.reload();
  };
  const toggleChannelFilter = (id: FilterableChannelId) => {
    const platformIds = (filterAccountsByChannel()[id] ?? []).map((a) => a.id);
    const next = toggleTwoLevelPlatform(tickedChannels(), effectiveAccountIds(), id, platformIds);
    applyChannelScope(next.channels, next.accountIds);
  };
  const toggleAccountFilter = (channelId: FilterableChannelId, accountId: number) => {
    const platformIds = (filterAccountsByChannel()[channelId] ?? []).map((a) => a.id);
    const next = toggleTwoLevelAccount(tickedChannels(), effectiveAccountIds(), channelId, accountId, platformIds);
    applyChannelScope(next.channels, next.accountIds);
  };
  /** RS #522: turns the "all platforms" mode on instead of storing today's list (a new platform would be left out). */
  const selectAllChannelFilters = () => {
    setInboxChannels([], true, []);
    selectedKeys.set(new Set());
    inboxFailed.set(false);
    void inbox.reload();
  };
  const clearChannelFilters = () => applyChannelScope([], []);

  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  const setSearch = (next: string) => {
    search.set(next);
    if (searchTimer !== null) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchTimer = null; inboxFailed.set(false); void inbox.reload(); }, 180);
  };

  const openStarted = async (conversationId: number) => {
    newChat.set(false);
    await inbox.reload();
    const findRow = () =>
      inbox
        .items()
        .find(
          (i) =>
            i.conversationId === conversationId ||
            i.replyTargets.some((t) => t.conversationId === conversationId),
        );
    let row = findRow();
    if (!row && isFiltered(tab(), effectiveChannels(), search(), effectiveAccountIds())) {
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      tab.set("all");
      search.set("");
      setInboxChannels([], true, []);
      inboxFailed.set(false);
      await inbox.reload();
      row = findRow();
    }
    if (row) choose(row);
  };

  const handleLeadLinkChanged = async (change: LeadLinkChange) => {
    await inbox.reload();
    const list = inbox.items();
    let next: InboxItem | undefined;
    if (typeof change.leadId === "number") {
      next = list.find((i) => i.leadId === change.leadId || i.key === `lead:${change.leadId}`);
    }
    if (!next && typeof change.unlinkedIdentityId === "number") {
      next = list.find((i) => i.identityId === change.unlinkedIdentityId || i.key === `identity:${change.unlinkedIdentityId}`);
    }
    if (!next && change.conversationIds && change.conversationIds.length > 0) {
      const idSet = new Set(change.conversationIds);
      next = list.find((i) => itemConversationIds(i).some((id) => idSet.has(id)));
    }
    if (next) choose(next);
    else {
      closeAllPopovers();
      clearMediaCache();
      current.set(null);
    }
  };

  // ---- Composer handlers (OS picker, clipboard, quick templates, emoji/sticker, send) ----

  const loadMentionMembers = async (keepPicked = false) => {
    const t = activeTarget();
    if (!t || mentionMembersFor === t.conversationId) return;
    const convId = t.conversationId;
    mentionMembersFor = convId;
    mentionMembers.set([]);
    if (!keepPicked) pickedMentions.set([]);
    try {
      const rows = (await ConversationNetwork.groupMembers(convId)) as GroupMemberDetail[];
      if (mentionMembersFor === convId) mentionMembers.set(Array.isArray(rows) ? rows : []);
    } catch (e) {
      // Suggestions are optional: the message can still be typed and sent without them.
      if (mentionMembersFor === convId) mentionMembersFor = null;
      report(e, { retry: () => { void loadMentionMembers(keepPicked); } });
    }
  };

  /** The group's members may have changed (sync, import, a member list opened): read them again, keep the picks. */
  const refreshMentionMembers = () => {
    mentionMembersFor = null;
    if (isActiveGroup() && activeMentionQuery(draft()) !== null) void loadMentionMembers(true);
  };

  const pickMention = (member: GroupMemberDetail) => {
    const token = activeMentionQuery(draft());
    if (token === null) return;
    draft.set(applyMention(draft(), token, member));
    if (!pickedMentions().some((p) => p.identity_id === member.identity_id)) {
      pickedMentions.set([...pickedMentions(), member]);
    }
    focusComposer();
  };

  const handleDraftChange = (val: string) => {
    draft.set(val);
    if (isActiveGroup() && activeMentionQuery(val) !== null) void loadMentionMembers();
    const token = findSlashToken(val, val.length);
    if (token) {
      activeReactionMessageId.set(null);
      activeSlashToken.set(token);
      quickPickerQuery.set(token.query);
      quickPickerSlashDriven.set(true);
      quickPickerOpen.set(true);
      emojiPickerOpen.set(false);
      if (quickTemplates().length === 0) void loadQuickTemplates();
    } else if (quickPickerSlashDriven()) {
      closeQuickPicker();
    }
  };

  const selectQuickTemplate = (tpl: QuickTemplate) => {
    const token = activeSlashToken();
    let caret: number | undefined;
    if (token) {
      const next = replaceSlashToken(draft(), token, tpl.bodyText);
      draft.set(next.value);
      caret = next.caret;
    } else {
      const cur = draft();
      if (cur === "") draft.set(tpl.bodyText);
      else draft.set(cur.endsWith(" ") ? `${cur}${tpl.bodyText}` : `${cur} ${tpl.bodyText}`);
    }
    activeSlashToken.set(null);
    quickPickerSlashDriven.set(false);
    quickPickerOpen.set(false);
    focusComposer({ caret });
    void ConversationActions.markQuickTemplateUsed({ id: tpl.id })
      .then(() => loadQuickTemplates())
      .catch(() => {});
  };

  const hydrateStagedThumbnail = (localId: string, staged: StagedAttachment) => {
    if (!isImageAttachment({ mediaType: staged.mediaType, mimeType: staged.mimeType })) return;
    void (ConversationNetwork.readStagedImageDataUrl(staged.stagedAttachmentId) as Promise<{ dataUrl?: string } | null>)
      .then((res) => {
        if (!res?.dataUrl) return;
        const stillPresent = attachments().some((item) => item.localId === localId);
        if (!stillPresent) {
          revokeMediaUrl(res.dataUrl);
          return;
        }
        const blobUrl = res.dataUrl.startsWith("data:image/") ? dataUrlToBlobUrl(res.dataUrl) : null;
        const thumbUrl = blobUrl ?? res.dataUrl;
        attachments.set(
          attachments().map((item) =>
            item.localId === localId ? { ...item, thumbnailDataUrl: thumbUrl } : item,
          ),
        );
      })
      .catch(() => {});
  };

  const appendStagedAttachments = (stagedList: StagedAttachment[], expectedKey?: string | null) => {
    if (expectedKey !== undefined && expectedKey !== null && current()?.key !== expectedKey) return;
    const added: ComposerAttachmentItem[] = stagedList.map((s) => {
      attachmentSeq += 1;
      const localId = `att-${attachmentSeq}`;
      return {
        localId,
        stagedAttachmentId: s.stagedAttachmentId,
        fileName: s.fileName,
        mediaType: s.mediaType,
        mimeType: s.mimeType,
        sizeBytes: s.fileSizeBytes,
        status: "ready",
        thumbnailDataUrl: null,
      };
    });
    attachments.set([...attachments(), ...added]);
    for (let i = 0; i < stagedList.length; i += 1) {
      hydrateStagedThumbnail(added[i].localId, stagedList[i]);
    }
    notify(`Đã đính kèm ${added.length} tệp vào hàng chờ.`, "success");
    focusComposer({ expectedKey });
  };

  const pickAttachments = async () => {
    const startedKey = current()?.key ?? null;
    const t = activeTarget();
    if (!t) {
      notify("Hội thoại này chưa có kênh để đính kèm tệp.", "warning");
      return;
    }
    if (pickingFiles()) return;
    pickingFiles.set(true);
    try {
      const staged = (await ConversationNetwork.pickAndStageAttachments(t.conversationId)) as StagedAttachment[];
      if (Array.isArray(staged) && staged.length > 0) {
        appendStagedAttachments(staged, startedKey);
      }
    } catch (e) {
      report(e, { retry: () => { void pickAttachments(); } });
    } finally {
      pickingFiles.set(false);
    }
  };

  const pasteClipboardImage = async () => {
    const startedKey = current()?.key ?? null;
    const t = activeTarget();
    if (!t) {
      notify("Hội thoại này chưa có kênh để dán ảnh.", "warning");
      return;
    }
    if (pickingFiles()) return;
    pickingFiles.set(true);
    try {
      const staged = (await ConversationNetwork.stageClipboardImageFromSystem(t.conversationId)) as StagedAttachment | null;
      if (!staged) {
        notify("Clipboard hiện không có hình ảnh.", "info");
        return;
      }
      appendStagedAttachments([staged], startedKey);
    } catch (e) {
      report(e, { retry: () => { void pasteClipboardImage(); } });
    } finally {
      pickingFiles.set(false);
    }
  };

  /** Ctrl+V / drop: stages the files the shell handed over (or says why not) and queues them like a picked file. */
  const stageFromEvent = async (
    event: unknown,
    stage: (conversationId: number, event: unknown) => Promise<unknown>,
    noTarget: string,
  ) => {
    const startedKey = current()?.key ?? null;
    const t = activeTarget();
    if (!t) {
      notify(noTarget, "warning");
      return;
    }
    if (pickingFiles()) return;
    pickingFiles.set(true);
    try {
      const staged = await stage(t.conversationId, event);
      if (Array.isArray(staged) && staged.length > 0) appendStagedAttachments(staged as StagedAttachment[], startedKey);
    } catch (e) {
      report(e);
    } finally {
      pickingFiles.set(false);
    }
  };

  const pasteFiles = (event: PasteEvent) =>
    stageFromEvent(event, (id, e) => ConversationNetwork.stagePastedFiles(id, e), "Hội thoại này chưa có kênh để dán tệp.");

  const dropFiles = (event: DropEventLike) =>
    stageFromEvent(event, (id, e) => ConversationNetwork.stageDroppedFiles(id, e), "Hội thoại này chưa có kênh để thả tệp.");

  const removeAttachment = async (item: ComposerAttachmentItem) => {
    if (item.stagedAttachmentId === null) {
      revokeMediaUrl(item.thumbnailDataUrl);
      attachments.set(attachments().filter((a) => a.localId !== item.localId));
      return;
    }
    attachments.set(attachments().map((a) => (a.localId === item.localId ? { ...a, status: "removing" } : a)));
    try {
      await ConversationNetwork.discardStagedAttachment(item.stagedAttachmentId);
      revokeMediaUrl(item.thumbnailDataUrl);
      attachments.set(attachments().filter((a) => a.localId !== item.localId));
    } catch (e) {
      const f = report(e, { retry: () => { void removeAttachment(item); } });
      if (f.code === "not_found") {
        revokeMediaUrl(item.thumbnailDataUrl);
        attachments.set(attachments().filter((a) => a.localId !== item.localId));
      } else {
        attachments.set(attachments().map((a) => (a.localId === item.localId ? { ...a, status: "ready" } : a)));
      }
    }
  };

  const sendSticker = async (sticker: ZaloStickerRef) => {
    const c = current();
    const t = activeTarget();
    if (!c || !t || sending()) return;
    sending.set(true);
    try {
      const batchId = `sticker-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      await ConversationActions.sendBatch({
        conversationId: t.conversationId,
        clientBatchId: batchId,
        replyToMessageId: replyingTo()?.id ?? null,
        parts: [
          {
            clientPartId: `${batchId}-p1`,
            type: "sticker",
            stickerId: sticker.stickerId,
            cateId: sticker.cateId,
            stickerType: sticker.stickerType,
            url: sticker.url,
          },
        ],
        messageTag: null,
      });
      replyingTo.set(null);
      closeAllPopovers();
      scrollToBottom(true);
      await refreshTimeline(c);
      scrollToBottom(true);
    } catch (e) {
      report(e, { say: SEND_SAYS, retry: () => { void sendSticker(sticker); } });
    } finally {
      sending.set(false);
    }
  };

  const send = async () => {
    if (sending()) return;
    const c = current();
    const t = activeTarget();
    const text = draft().trim();
    const readyAttachments = attachments().filter((a) => a.status === "ready" && a.stagedAttachmentId !== null);
    if (!c || !t) { notify("Hội thoại này chưa có kênh để trả lời.", "warning"); return; }
    if (text === "" && readyAttachments.length === 0) {
      notify("Nhập nội dung trước khi gửi.", "warning");
      return;
    }
    if (t.channel === "messenger") {
      const windowStatus = evaluateFacebookWindow(facebookLastInbound(), fbNow());
      const policy = validateFacebookOutbound(windowStatus, fbSelectedTag());
      if (!policy.allowed) {
        if (windowStatus.freeWindow || !windowStatus.humanAgentEligible) {
          notify(policy.reason ?? "Không thể gửi tin do chính sách 24 giờ của Facebook.", "warning");
        }
        return;
      }
    }
    const isEmailSend = normalizeChannelKey(t.channel) === "email";
    const subjectToSend = isEmailSend ? emailSubject().trim() : "";
    const ccToSend = isEmailSend ? emailCc().trim() : "";
    if (isEmailSend && ccToSend !== "") {
      const ccErr = validateCcList(ccToSend);
      if (ccErr !== null) {
        notify(ccErr, "warning");
        return;
      }
    }
    sending.set(true);
    try {
      const replyId = replyingTo()?.id ?? null;
      // The plain send has no mention field, so a draft with `@mentions` goes out as a batch with a text part.
      const mentions = isActiveGroup() ? mentionsFor(text, pickedMentions(), { allowAll: isZaloGroup() }) : [];
      if (readyAttachments.length > 0 || replyId !== null || mentions.length > 0 || (t.channel === "messenger" && fbSelectedTag() !== null)) {
        const batchId = `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const parts: Record<string, unknown>[] = [];
        let partIndex = 0;
        // Email: the backend sends one mail per part, so the caption rides on the first attachment part and the
        // text + files leave as ONE multipart/mixed mail. Zalo, WhatsApp and Messenger keep the text part apart
        // (the Messenger Graph API needs text and attachment as separate sends).
        const captionOnFirstAttachment = t.channel === "email" && text !== "" && readyAttachments.length > 0;
        if (text !== "" && !captionOnFirstAttachment) {
          partIndex += 1;
          parts.push({
            clientPartId: `${batchId}-p${partIndex}`,
            type: "text",
            text,
            ...(mentions.length > 0 ? { mentions } : {}),
          });
        }
        for (const att of readyAttachments) {
          partIndex += 1;
          parts.push({
            clientPartId: `${batchId}-p${partIndex}`,
            type: "attachment",
            stagedAttachmentId: att.stagedAttachmentId,
            ...(captionOnFirstAttachment && partIndex === 1 ? { text } : {}),
          });
        }
        await ConversationActions.sendBatch({
          conversationId: t.conversationId,
          clientBatchId: batchId,
          replyToMessageId: replyId,
          parts,
          messageTag: t.channel === "messenger" ? fbSelectedTag() : null,
          ...(isEmailSend && subjectToSend !== "" ? { subject: subjectToSend } : {}),
          ...(isEmailSend && ccToSend !== "" ? { cc: ccToSend } : {}),
        });
      } else {
        await ConversationActions.sendMessage({
          conversationId: t.conversationId,
          channelAccountId: t.channelAccountId,
          text,
          ...(isEmailSend && subjectToSend !== "" ? { subject: subjectToSend } : {}),
          ...(isEmailSend && ccToSend !== "" ? { cc: ccToSend } : {}),
        });
      }
    } catch (e) {
      report(e, { say: SEND_SAYS, refresh: () => { void refreshTimeline(c); }, retry: () => { void send(); } });
      sending.set(false);
      return;
    }
    draft.set("");
    if (isEmailSend) {
      emailCc.set("");
      emailSubjectDirty.set(false);
    }
    pickedMentions.set([]);
    for (const item of attachments()) {
      revokeMediaUrl(item.thumbnailDataUrl);
    }
    attachments.set([]);
    replyingTo.set(null);
    closeAllPopovers();
    fbSelectedTag.set(null);
    sending.set(false);
    // My own message always follows to the end, even when I had scrolled up (Enter, Send, attachment, template).
    scrollToBottom(true);
    await refreshTimeline(c);
    scrollToBottom(true);
  };

  // ---- Core events & cleanup ----

  let inboxTimer: ReturnType<typeof setTimeout> | null = null;
  const reloadInboxSoon = () => {
    if (inboxTimer !== null) clearTimeout(inboxTimer);
    inboxTimer = setTimeout(() => { inboxTimer = null; void refreshInbox(); }, 150);
  };
  const conversationOf = (payload: unknown): number | null => {
    // The engine and the host emit camelCase, native shell events can carry snake_case (like shellDesktop.ts).
    const p = payload as { conversationId?: unknown; conversation_id?: unknown } | null;
    const id = p?.conversationId ?? p?.conversation_id;
    return typeof id === "number" ? id : null;
  };
  // Native events and the ones the host emits after a worker write (`coreEvents.ts`, #173) arrive the same way.
  const onCoreEvent = (name: string, payload: unknown) => {
    if (name === "account-status-changed") {
      if (!applyAccountStatusChangedEvent(payload)) void loadManagedAccounts({ includeDisabled: false });
      return;
    }
    if (name !== "conversation-invalidated" && name !== "conversation-message-delta") return;
    const eventConv = conversationOf(payload);
    const reason = (payload as { reason?: unknown } | null)?.reason;
    const deltaMessage = name === "conversation-message-delta" ? (payload as { message?: Message } | null)?.message : undefined;
    if (deltaMessage && typeof deltaMessage.id === "number" && eventConv !== null) {
      // RS #442: a new message floats its row to the top at once (preview, clock, unread, pin-aware), on every channel.
      let found = false;
      inbox.patch((rows) => {
        const at = findInboxRow(rows, eventConv);
        const row = at >= 0 ? rows[at] : null;
        const res = applyInboxDelta(rows, eventConv, deltaMessage, {
          alreadyCounted: countedDeltaIds.has(deltaMessage.id) || messages().some((m) => m.id === deltaMessage.id),
          holdsRead: row !== null && holdsRead(row.key),
        });
        found = res.found;
        if (res.unreadAdded) countedDeltaIds.add(deltaMessage.id);
        if (countedDeltaIds.size > 500) countedDeltaIds.clear();
        return res.advanced || res.unreadAdded ? res.rows : rows;
      });
      if (!found) reloadInboxSoon();
    } else if (!(reason === "metadata" && eventConv !== null && recentlyToggled(eventConv))) {
      reloadInboxSoon();
    }
    // RS #437: the reloaded inbox page reaches the open header through `reconcileAfterInboxPage`. A profile event naming no
    // conversation (`null` / `0`) matches nothing below, so no timeline refresh; one naming the open conversation merges
    // in place (`refreshTimeline` keeps scroll position and the composer draft).
    const c = current();
    const convId = conversationOf(payload);
    if (!c || convId === null || !itemConversationIds(c).includes(convId)) return;
    const delta = (payload as { message?: Message } | null)?.message;
    if (name === "conversation-message-delta" && delta && typeof delta.id === "number") {
      if (canFilterConversationTargets(c)) {
        const opts = targetOptionsOf(c);
        const hasConvKeys = opts.some((o) => (o.key ?? o.normalized).startsWith("conv:"));
        if (hasConvKeys) {
          const targetCid = delta.conversationId ?? convId;
          const deltaChannel = resolveMessageChannel(delta, c, convId);
          const allowed = opts.some((o) => {
            const k = o.key ?? o.normalized;
            if (!isFilterKeyEnabled(k, activeChannels())) return false;
            if (k.startsWith("conv:")) {
              if (o.conversationId === targetCid) return true;
              if (o.conversationIds?.includes(targetCid)) return true;
              if (
                deltaChannel !== null &&
                typeof delta.channelAccountId === "number" &&
                o.normalized === deltaChannel &&
                o.channelAccountId === delta.channelAccountId
              ) {
                return true;
              }
              return false;
            }
            return deltaChannel !== null && o.normalized === deltaChannel;
          });
          if (!allowed) return;
        } else {
          const deltaChannel = resolveMessageChannel(delta, c, convId);
          if (deltaChannel !== null && !isFilterKeyEnabled(deltaChannel, activeChannels())) {
            return;
          }
        }
      }
      const known = messages().some((m) => m.id === delta.id);
      const fresh = countNewInboundMessages(messages(), [delta]);
      const follow = isAtBottom();
      if (!follow) unreadBelowCount.set(unreadBelowCount() + fresh);
      // A status upgrade (sent -> delivered -> read) replaces the row in place, a new row (mine from another device too) is appended.
      messages.set(mergeMessages(messages(), [delta]));
      if (follow && fresh > 0) followNewInbound();
      else if (follow && !known) scrollToBottom(true);
    } else {
      // Pin the epoch and the conversation: a reload that fires after the user moved on is dropped, never written.
      const epoch = opened;
      const key = c.key;
      timelineRefresh.request(() => {
        const now = current();
        if (epoch !== opened || !now || now.key !== key) return;
        void refreshTimeline(now);
      });
    }
  };
  const stopCoreEvents = subscribeCoreEvents(onCoreEvent);
  const fbClock = setInterval(() => fbNow.set(Date.now()), 30_000);
  cleanup(() => {
    zaloEpoch += 1;
    stopCoreEvents();
    timelineRefresh.cancel();
    clearInterval(fbClock);
    if (inboxTimer !== null) clearTimeout(inboxTimer);
    if (searchTimer !== null) clearTimeout(searchTimer);
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    if (scrollSettleTimer !== null) clearTimeout(scrollSettleTimer);
    closeAllPopovers();
    resetEmailReaderState();
    clearMediaCache();
    clearStagedAttachments();
  });

  void inbox.reload();
  void loadQuickTemplates();
  void loadManagedAccounts({ includeDisabled: false });
  // RS #424: opening Hội thoại revives a Zalo worker that died of a transient failure (never after fatal exit / explicit stop).
  recoverZaloWorkerOnScreenOpen();
  const zaloWorkerNoticeText = computed(() => zaloWorkerNotice(zaloWorkerState(), zaloWorkerPermanent()));
  const showZaloWorkerNotice = computed(
    () => zaloWorkerNoticeText() !== null && (current()?.channels ?? []).some((b) => normalizeChannelKey(b.channel) === "zalo"),
  );

  /**
   * One inbox row, shared by the list and the "Đã ghim" strip. Selection reads ONE signal (`selectedKeys`), the hover actions
   * are plain buttons (no per-row signal, no per-row Tooltip), so a virtualized row stays cheap (RS #426).
   */
  const renderInboxRow = (c: () => InboxItem, zone: "list" | "pinned") => {
    const picked = () => selectMode() && selectedKeys().has(c().key);
    const muted = () => c().isMuted === true;
    return (
      <View class="group/row relative">
        <Base
          testID={zone === "pinned" ? `inbox-pinned-${c().key}` : `inbox-${c().key}`}
          selected={selectMode() ? picked() : current()?.key === c().key}
          accessibilityLabel={c().title}
          onPress={() => onInboxRowPress(c())}
          class={`h-16 flex-row items-center gap-3 px-3 ${ROW}`}
        >
          <If when={selectMode()}>
            <View testID={`inbox-select-${zone === "pinned" ? "pinned-" : ""}${c().key}`} accessibilityLabel={picked() ? "Đã chọn" : "Chưa chọn"}>
              <Icon name={picked() ? "square-check" : "square"} size={18} class={picked() ? "tint-ink" : "tint-ink-secondary"} />
            </View>
          </If>
          <View class="relative shrink-0">
            <ConversationAvatar item={c} size={40} testID={zone === "pinned" ? `inbox-pinned-avatar-${c().key}` : `inbox-avatar-${c().key}`} />
            <ChannelCorner channel={() => lastMessageChannel(c())} testID={`inbox-channel-badge-${zone === "pinned" ? "pinned-" : ""}${c().key}`} />
          </View>
          <View class="min-w-0 flex-1 gap-0.5">
            {/* Line 1: bold name, then ONE trailing slot: the time, swapped for the hover actions in place (RS #494). */}
            <View class="flex-row items-center gap-2">
              <Text class={`min-w-0 flex-1 truncate text-[13px] ${c().unreadCount > 0 && !muted() ? "font-semibold" : "font-medium"} text-ink`}>{c().title}</Text>
              <View testID={`inbox-trailing-${zone === "pinned" ? "pinned-" : ""}${c().key}`} class="relative h-6 w-[68px] shrink-0 items-end justify-center">
                <View class="transition-opacity duration-150 ease-out motion-reduce:transition-none group-hover/row:opacity-0 group-focus-within/row:opacity-0">
                  <Text testID={`inbox-time-${zone === "pinned" ? "pinned-" : ""}${c().key}`} class="text-[11px] tabular-nums text-ink-tertiary">{inboxTimeLabel(c().lastMessageAt, fbNow())}</Text>
                </View>
              </View>
            </View>
            {/* Line 2: one-line preview, optional Progressive-Disclosure account pill (>= 2 accounts on platform), state icons & unread badge. */}
            <View class="flex-row items-center gap-1.5">
              <Text testID={`inbox-preview-${zone === "pinned" ? "pinned-" : ""}${c().key}`} class="min-w-0 flex-1 truncate text-xs text-ink-secondary">
                {formatEmoticons(
                  inboxPreviewText(
                    isEmailThreadConversation(c()) ? cleanLegacyEmailSnippet(c().lastMessagePreview) : c().lastMessagePreview,
                    c().lastMessageAt,
                    c().title,
                  ),
                )}
              </Text>
              <If when={resolveInboxRowAccountPill(c(), accountMetaMap(), accountCountsByChannel()) !== null}>
                <View
                  testID={`inbox-account-pill-${zone === "pinned" ? "pinned-" : ""}${c().key}`}
                  class="h-4 max-w-[96px] shrink-0 flex-row items-center gap-1 rounded-full border border-edge bg-ink/5 px-1.5"
                >
                  <View
                    class={`h-1.5 w-1.5 shrink-0 rounded-full ${accountColorSpec(resolveInboxRowAccountPill(c(), accountMetaMap(), accountCountsByChannel())?.colorTag).dotClass}`}
                  />
                  <Text class="min-w-0 truncate text-[10px] leading-none text-ink-secondary">
                    {resolveInboxRowAccountPill(c(), accountMetaMap(), accountCountsByChannel())?.nickname ?? ""}
                  </Text>
                </View>
              </If>
              <If when={c().isPinned === true}><Icon testID={`inbox-pin-icon-${c().key}`} name="pin" size={12} class="tint-ink-tertiary" /></If>
              <If when={muted()}><Icon testID={`inbox-mute-icon-${c().key}`} name="bell-off" size={12} class="tint-ink-tertiary" /></If>
              <If when={c().unreadCount > 0}><Badge testID={`inbox-unread-badge-${zone === "pinned" ? "pinned-" : ""}${c().key}`} label={String(c().unreadCount)} tone={muted() ? "neutral" : "success"} /></If>
            </View>
          </View>
        </Base>
        <If when={!selectMode()}>
          <View class="absolute right-3 top-[11px] h-6 w-[68px] flex-row items-center justify-end opacity-0 transition-opacity duration-150 ease-out motion-reduce:transition-none group-hover/row:opacity-100 group-focus-within/row:opacity-100">
            {rowAction(`inbox-pin-${zone === "pinned" ? "pinned-" : ""}${c().key}`, () => (c().isPinned === true ? "pin-off" : "pin"), () => (c().isPinned === true ? "Bỏ ghim" : "Ghim hội thoại"), () => { void togglePinConversation(c()); })}
            {rowAction(`inbox-mute-${zone === "pinned" ? "pinned-" : ""}${c().key}`, () => (muted() ? "bell" : "bell-off"), () => (muted() ? "Bật lại thông báo" : "Tắt thông báo"), () => { void toggleMuteConversation(c()); })}
            {rowAction(`inbox-unread-${zone === "pinned" ? "pinned-" : ""}${c().key}`, () => (c().unreadCount > 0 ? "check-check" : "mail-open"), () => (c().unreadCount > 0 ? "Đánh dấu đã đọc" : "Đánh dấu chưa đọc"), () => toggleUnreadConversation(c()))}
          </View>
        </If>
      </View>
    );
  };
  const noIdentity = () => { const it = current(); return it === null || resolveIdentityId(it) === null; };
  const convMenuItem = (testID: string, icon: IconName, label: string, onPress: () => void, danger = false, disabled = false) => (
    <Base
      testID={testID}
      accessibilityLabel={label}
      disabled={disabled}
      onPress={() => { convMenuOpen.set(false); onPress(); }}
      class={`flex-row items-center gap-2.5 disabled:opacity-50 ${POPUP_ITEM} ${FOCUS}`}
    >
      <Icon name={icon} size={16} class={danger ? "tint-danger" : "tint-ink-secondary"} />
      <Text class={`min-w-0 flex-1 text-[13px] ${danger ? "text-danger" : "text-ink"}`}>{label}</Text>
    </Base>
  );
  const rowAction = (testID: string, icon: () => IconName, label: () => string, onPress: () => void) => (
    <Base testID={testID} accessibilityLabel={label()} onPress={onPress} class={`h-6 w-[22px] items-center justify-center rounded-full cursor-pointer ${PRESS} transition duration-150 ease-out active:scale-[0.96] motion-reduce:active:scale-100`}>
      <Icon name={icon()} size={13} class="tint-ink-secondary" />
    </Base>
  );

  return (
    <View class="min-h-0 flex-1 flex-row bg-app" onLayout={({ bounds }) => screenWidth.set(bounds.size.width)}>
      {/* Left sidebar: Inbox */}
      <View testID="inbox-pane" class={`w-[${INBOX_WIDTH}px] shrink-0 border-r-[0.5px] border-edge bg-panel ${inboxYields() ? "hidden" : ""}`}>
        <View class="gap-2 px-4 pb-1 pt-3">
          <View class="h-8 flex-row items-center justify-between gap-2">
            <View class="min-w-0 flex-1 flex-row items-baseline gap-2">
              <Text testID="inbox-title" class="shrink-0 text-[18px] font-semibold text-ink">Hộp thư</Text>
              <Text testID="inbox-caption" class="min-w-0 truncate text-xs text-ink-secondary">{inbox.ready() ? `${inbox.total()} hội thoại` : "Đang mở hộp thư…"}</Text>
            </View>
            <View class="shrink-0 flex-row items-center gap-1">
              <IconButton
                testID="inbox-select-mode-btn"
                icon="list-checks"
                label={selectMode() ? "Thoát chế độ chọn nhiều" : "Chọn nhiều hội thoại"}
                tooltip={selectMode() ? "Thoát chế độ chọn nhiều" : "Chọn nhiều hội thoại"}
                class={selectMode() ? "bg-ink/10" : ""}
                iconClass={selectMode() ? "tint-ink" : "tint-ink-secondary"}
                onPress={toggleSelectMode}
              />
              <Button testID="new-chat" size="sm" label="Tin mới" icon="plus" onPress={() => newChat.set(true)} />
            </View>
          </View>
          <View class="flex-row items-center gap-1">
            <View class="min-w-0 flex-1">
              <Input testID="inbox-search" variant="search" value={search()} onValue={setSearch} placeholder="Tìm theo tên hoặc tin nhắn" />
            </View>
            <InboxChannelFilter
              channels={tickedChannels}
              effective={effectiveChannels}
              selectedAccountIds={effectiveAccountIds}
              accountsByChannel={filterAccountsByChannel}
              options={channelChips}
              unread={channelUnread}
              enabled={channelEnabled}
              onToggle={toggleChannelFilter}
              onToggleAccount={toggleAccountFilter}
              onSelectAll={selectAllChannelFilters}
              onClear={clearChannelFilters}
              open={channelMenuOpen}
              onOpen={(o) => { if (o) tabMoreOpen.set(false); channelMenuOpen.set(o); }}
            />
          </View>
          <InboxStatusTabs
            tab={tab}
            unread={unreadTotal}
            waiting={waitingTotal}
            onTab={setTab}
            moreOpen={tabMoreOpen}
            onMoreOpen={(o) => { if (o) channelMenuOpen.set(false); tabMoreOpen.set(o); }}
          />
          <InboxChannelChip
            channels={effectiveChannels}
            selectedAccountIds={effectiveAccountIds}
            accountsByChannel={filterAccountsByChannel}
            options={channelChips}
            onClear={clearChannelFilters}
          />
          <If when={selectMode()}>
            <View testID="inbox-batch-bar" class="gap-2 rounded-[8px] bg-ink/4 px-3 py-2">
              <View class="flex-row items-center justify-between gap-2">
                <Base testID="inbox-select-all" accessibilityLabel={allSelected() ? "Bỏ chọn tất cả" : "Chọn tất cả"} onPress={toggleSelectAll} class={`flex-row items-center gap-2 px-1 py-1 ${ROW}`}>
                  <Icon name={allSelected() ? "square-check" : "square"} size={16} class="tint-ink" />
                  <Text class="text-[13px] text-ink">{allSelected() ? "Bỏ chọn tất cả" : "Chọn tất cả"}</Text>
                </Base>
                <Text testID="inbox-selected-count" class="text-[13px] font-medium tabular-nums text-ink">{`Đã chọn ${selectedCount()}`}</Text>
              </View>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <Button testID="inbox-batch-read" size="sm" variant="secondary" icon="check-check" label="Đã đọc" disabled={selectedCount() === 0 || batchBusy()} onPress={() => { void batchReadSelected(); }} />
                <Button
                  testID="inbox-batch-pin"
                  size="sm"
                  variant="secondary"
                  icon={selectedCount() > 0 && selectedItems().every((r) => r.isPinned === true) ? "pin-off" : "pin"}
                  label={selectedCount() > 0 && selectedItems().every((r) => r.isPinned === true) ? "Bỏ ghim" : "Ghim"}
                  disabled={selectedCount() === 0 || batchBusy()}
                  onPress={() => { void batchPinSelected(); }}
                />
                <Button testID="inbox-batch-delete" size="sm" variant="destructive" icon="trash-2" label="Xoá" disabled={selectedCount() === 0 || batchBusy()} onPress={askBatchDelete} />
                <Button testID="inbox-batch-cancel" size="sm" variant="ghost" label="Xong" onPress={exitSelectMode} />
              </View>
            </View>
          </If>
        </View>
        <If when={!inbox.ready() && !inboxFailed()}><LoadingState rows={6} /></If>
        <If when={!inbox.ready() && inboxFailed()}>
          <ErrorState message="Chưa tải được hộp thư. Kiểm tra kết nối rồi thử lại." onRetry={() => { inboxFailed.set(false); void inbox.reload(); }} />
        </If>
        <If when={inbox.ready() && inbox.total() === 0 && !isFiltered(tab(), effectiveChannels(), search(), effectiveAccountIds())}><EmptyState icon="inbox" title="Hộp thư trống" hint="Tin nhắn mới từ các kênh sẽ hiện ở đây." /></If>
        <If when={inbox.ready() && inbox.total() === 0 && isFiltered(tab(), effectiveChannels(), search(), effectiveAccountIds())}>
          <EmptyState icon="search" title="Không có hội thoại khớp" hint="Đổi bộ lọc hoặc xoá từ khoá." />
        </If>
        <If when={stripShown()}>
          <View testID="inbox-pinned-strip">
            <Base testID="inbox-pinned-header" accessibilityLabel={pinStripOpen() ? "Thu gọn mục đã ghim" : "Mở mục đã ghim"} onPress={() => pinStripOpen.set(!pinStripOpen())} class={`h-6 flex-row items-center gap-1 px-3 cursor-pointer disabled:cursor-default ${FOCUS}`}>
              <Icon name={pinStripOpen() ? "chevron-down" : "chevron-right"} size={12} class="tint-ink-tertiary" />
              <Text class="min-w-0 flex-1 text-[11px] font-semibold text-ink-tertiary">Đã ghim</Text>
              <Text testID="inbox-pinned-count" class="text-[11px] tabular-nums text-ink-tertiary">{String(pinnedRows().length)}</Text>
            </Base>
            <If when={pinStripOpen()}>
              <Scroll class="max-h-[190px]">
                <Each of={pinnedRows()} key={(r) => r.key}>
                  {(r) => renderInboxRow(r, "pinned")}
                </Each>
              </Scroll>
            </If>
          </View>
        </If>
        <List testID="inbox-list" each={listRows()} keyExtractor={(c) => c.key} estimatedItemSize={64}
          onLoadMore={() => { void inbox.more(); }} class="min-h-0 flex-1 px-2 pb-2">
          {(c) => renderInboxRow(c, "list")}
        </List>
      </View>

      {/* Right pane: Open conversation */}
      <View testID="chat-pane" class="min-w-0 min-h-0 flex-1 bg-app">
        <If when={!current()}><EmptyState icon="message-circle" title="Chọn một hội thoại" hint="Tin nhắn hiện ở đây." /></If>
        <If when={current()}>
          {(c) => (
            <View class="min-h-0 flex-1">
              {/* RS #494 header, 56px: avatar, name + channel glyph, sub-line (phone / group / channel); 3 buttons (search, info panel, ⋯ menu) */}
              <View testID="chat-header" class="h-14 shrink-0 flex-row items-center gap-3 border-b-[0.5px] border-edge px-4">
                <ConversationAvatar item={c} size={36} testID="chat-header-avatar" />
                <View class="min-w-0 flex-1 gap-0.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text testID="chat-title" class="min-w-0 shrink truncate text-[15px] font-semibold text-ink">{c().title}</Text>
                    <If when={!canFilterConversationTargets(c())}>
                      <ChannelBadgeRow
                        channels={c().channels}
                        replyTargets={c().replyTargets}
                        variant="glyph"
                        testIDPrefix="header-channel-badge"
                      />
                    </If>
                  </View>
                  <If when={showZaloWorkerNotice()}>
                    <Text testID="chat-zalo-worker-notice" class="truncate text-xs text-warning">{zaloWorkerNoticeText() ?? ""}</Text>
                  </If>
                  <If when={!showZaloWorkerNotice()}>
                    <View class="flex-row items-center gap-1.5">
                      <If when={isEmailThread() && threadEmailSubject() !== ""}>
                        <View
                          testID="chat-email-subject"
                          class="max-w-[320px] shrink flex-row items-center gap-1 rounded-full border border-edge bg-inset px-2 py-0.5"
                        >
                          <Icon name="mail" size={11} class="shrink-0 tint-accent-text" />
                          <Text class="min-w-0 flex-1 truncate text-[11px] font-medium text-ink">
                            {threadEmailSubject()}
                          </Text>
                        </View>
                      </If>
                      <Text testID="chat-caption" class="min-w-0 flex-1 truncate text-xs text-ink-secondary">
                        {(() => {
                          const opts = targetOptionsOf(c());
                          const labelMap = new Map(opts.map((o) => [o.key ?? o.normalized, o.label]));
                          return chatSubline(c(), opts.map((o) => o.key ?? o.normalized), activeChannels(), labelMap);
                        })()}
                      </Text>
                    </View>
                  </If>
                </View>
                <If when={canFilterConversationTargets(c())}>
                  <View class="shrink-0">
                    <ChannelViewFilter
                      options={() => targetOptionsOf(c())}
                      activeChannels={activeChannels}
                      onToggle={toggleChannelView}
                      onSelectAll={selectAllChannelViews}
                    />
                  </View>
                </If>

                <View class="shrink-0 flex-row items-center gap-1">
                  <IconButton
                    testID="conv-search-toggle"
                    icon="search"
                    label="Tìm tin trong hội thoại"
                    tooltip="Tìm tin trong hội thoại"
                    class={threadSearchOpen() ? "bg-ink/10" : ""}
                    iconClass={threadSearchOpen() ? "tint-ink" : "tint-ink-secondary"}
                    onPress={() => {
                      const next = !threadSearchOpen();
                      threadSearchOpen.set(next);
                      if (!next) {
                        threadSearchQuery.set("");
                        threadMatchIndex.set(0);
                      }
                    }}
                  />
                  <IconButton
                    testID="conv-info-drawer-toggle"
                    icon="panel-right"
                    label={infoDrawerOpen() ? "Đóng thông tin khách" : "Thông tin khách"}
                    tooltip={infoDrawerOpen() ? "Đóng thông tin khách" : "Thông tin khách"}
                    class={infoDrawerOpen() ? "bg-ink/10" : ""}
                    iconClass={infoDrawerOpen() ? "tint-ink" : "tint-ink-secondary"}
                    onPress={() => infoDrawerOpen.set(!infoDrawerOpen())}
                  />
                  <Popover
                    open={convMenuOpen()}
                    onOpenChange={(e) => convMenuOpen.set(e.open)}
                    placement="bottom"
                    align="end"
                    offset={6}
                    margin={12}
                    closeOnEscape
                    closeOnPressOutside
                    popupClass={reduceMotion() ? undefined : POPUP_MOTION}
                    popupStyle={{ backdropFilter: BLUR_FLOAT }}
                    popupStartingClass={reduceMotion() ? undefined : POPUP_FROM}
                    popupEndingClass={reduceMotion() ? undefined : POPUP_FROM}
                    trigger={
                      <Base
                        testID="conv-more-btn"
                        accessibilityLabel="Thêm tuỳ chọn hội thoại"
                        tooltip={<Tooltip text="Thêm" placement="bottom" delay={250} />}
                        selected={convMenuOpen()}
                        class={`h-8 w-8 items-center justify-center rounded-full cursor-pointer hover:bg-ink/6 active:bg-ink/8 selected:bg-ink/10 ${PRESS_SCALE} ${FOCUS}`}
                      >
                        <Icon name="ellipsis" size={18} class="tint-ink-secondary" />
                      </Base>
                    }
                  >
                    <View testID="conv-more-menu" class={`min-w-[220px] ${POPUP}`}>
                      {convMenuItem("conv-pin-btn", c().isPinned === true ? "pin-off" : "pin", c().isPinned === true ? "Bỏ ghim hội thoại" : "Ghim hội thoại", () => { void togglePinConversation(c()); })}
                      {convMenuItem("conv-mute-btn", c().isMuted === true ? "bell" : "bell-off", c().isMuted === true ? "Bật lại thông báo" : "Tắt thông báo", () => { void toggleMuteConversation(c()); })}
                      <If when={!isActiveGroup() && (c().leadId ?? null) === null}>
                        {convMenuItem("conv-link-btn", "link", "Liên kết khách hàng", () => leadLinkRequest.set("link"), false, noIdentity())}
                        {convMenuItem("conv-create-lead-btn", "user-plus", "Thêm vào khách hàng", () => leadLinkRequest.set("create"), false, noIdentity())}
                      </If>
                      <If when={!isActiveGroup() && (c().leadId ?? null) !== null}>
                        {convMenuItem("conv-relink-btn", "link", "Đổi khách hàng liên kết", () => leadLinkRequest.set("relink"))}
                        {convMenuItem("conv-unlink-btn", "unlink", "Bỏ liên kết khách hàng", () => leadLinkRequest.set("unlink"))}
                      </If>
                      <If when={isActiveGroup() && !isActiveNewsletter()}>
                        {convMenuItem("conv-group-members-btn", "users", "Thành viên nhóm", () => groupMembersOpen.set(true))}
                      </If>
                      <If when={isZaloGroup()}>
                        {convMenuItem("conv-sync-group-btn", "refresh-cw", "Đồng bộ lịch sử nhóm Zalo", () => { void syncZaloGroupHistory(); })}
                      </If>
                      <View class="mx-2 my-1 h-px bg-edge" />
                      {convMenuItem("conv-delete-btn", "trash-2", "Xoá hội thoại", () => { batchDeleteItems.set([]); deleteConvOpen.set(true); }, true)}
                    </View>
                  </Popover>
                  <LeadLinkActions
                    item={c}
                    variant="dialogs"
                    request={leadLinkRequest}
                    onRequestHandled={() => leadLinkRequest.set(null)}
                    onChanged={(change) => { void handleLeadLinkChanged(change); }}
                  />
                </View>
              </View>

              {/* Pinned Message Banner */}
              <PinnedMessageBanner
                pins={pins}
                activeIndex={activePinIndex}
                onCycle={() => activePinIndex.set(stepMatchIndex(activePinIndex(), 1, pins().length))}
                onJump={(messageId) => { void jumpToMessage(messageId); }}
                onUnpin={(messageId) => { void unpinById(messageId); }}
              />

              {/* In-Thread Search Bar */}
              <InThreadSearchBar
                open={threadSearchOpen}
                query={threadSearchQuery}
                matchCount={() => threadMatches().length}
                currentIndex={() => stepMatchIndex(threadMatchIndex(), 0, threadMatches().length)}
                activeMatch={activeMatchMessage}
                onQuery={(q) => {
                  threadSearchQuery.set(q);
                  threadMatchIndex.set(0);
                  const id = activeMatchId();
                  if (id !== null) void jumpToMessage(id);
                }}
                onPrev={() => {
                  threadMatchIndex.set(stepMatchIndex(threadMatchIndex(), -1, threadMatches().length));
                  const id = activeMatchId();
                  if (id !== null) void jumpToMessage(id);
                }}
                onNext={() => {
                  threadMatchIndex.set(stepMatchIndex(threadMatchIndex(), 1, threadMatches().length));
                  const id = activeMatchId();
                  if (id !== null) void jumpToMessage(id);
                }}
                onClose={() => {
                  threadSearchOpen.set(false);
                  threadSearchQuery.set("");
                  threadMatchIndex.set(0);
                }}
              />

              {/* RS #412: static B2B doodle wallpaper under the whole chat area (empty state, list, scroll button, composer). */}
              <View testID="chat-area" class="relative min-h-0 flex-1">
                <ChatWallpaper />
                <If when={!timelineReady() && !timelineFailed()}><LoadingState rows={5} /></If>
                <If when={timelineFailed()}>
                  <ErrorState message="Chưa tải được tin nhắn của hội thoại này." onRetry={() => { void loadTimeline(c()); }} />
                </If>
                <If when={timelineReady() && messages().length === 0}>
                  <View testID="chat-empty-card" class="flex-1 items-center justify-center p-8">
                    <View class="rounded-2xl border border-edge bg-menu/90">
                      <EmptyState icon="message-circle" title="Chưa có tin nhắn" hint="Gõ vào ô bên dưới để bắt đầu." />
                    </View>
                  </View>
                </If>

                {/* RS #422: explicit paging of a Zalo group's server history once the local timeline hit its bottom */}
                <If when={timelineReady() && isZaloGroup() && localExhausted() && zaloHasMore()}>
                  <View class="items-center border-b border-edge py-1.5">
                    <Button
                      testID="conv-zalo-load-older-btn"
                      variant="ghost"
                      size="sm"
                      icon="clock"
                      label={zaloLoadingMore() ? "Đang tải tin cũ…" : "Tải thêm tin cũ từ Zalo"}
                      disabled={zaloLoadingMore()}
                      onPress={() => { void loadOlderFromZalo(); }}
                    />
                  </View>
                </If>

                <EmailLinkConfirm url={emailPendingLink} onOpen={confirmEmailLink} onCancel={cancelEmailLink} />

                {/* Virtualized timeline list (native selectable text across bubbles + collage-grouped display rows) */}
                <If when={timelineReady() && displayRows().length > 0}>
                  <View class="relative min-h-0 flex-1">
                  <View selectable testID="chat-timeline-selectable" class="min-h-0 flex-1">
                    <List
                      ref={(el) => { chatListRef = el; }}
                      testID="chat-list"
                      each={displayRows()}
                      keyExtractor={(r) => r.key}
                      estimatedItemSize={76}
                      initialScrollAtEnd
                      stickyHeaderIndices={stickyDateIndices()}
                      maintainVisibleContentPosition={{ autoscrollToBottomThreshold: SCROLL_BOTTOM_THRESHOLD, animated: true }}
                      onViewableItemsChange={({ viewableItems }) => {
                        const rows = displayRows();
                        const last = rows[rows.length - 1];
                        if (last && viewableItems.some((t) => t.isViewable && t.key === last.key)) reachedBottom();
                        else if (viewableItems.length > 0) isAtBottom.set(false);
                      }}
                      onScroll={(e) => {
                        const gap = e.contentSize.height - (e.offset.y + e.size.height);
                        if (gap <= SCROLL_BOTTOM_THRESHOLD) reachedBottom();
                        else if (isAtBottom()) isAtBottom.set(false);
                      }}
                      onScrollDragStart={closeAllPopovers}
                      onLoadMoreAtStart={() => { void older(); }}
                      class="min-h-0 flex-1"
                    >
                      {(displayRow) => (
                        <>
                        <If when={displayRow().kind === "date_separator"}>
                          <View class="items-center py-2">
                            <View
                              testID={`chat-date-sep-${displayRow().dateKey ?? ""}`}
                              class="rounded-full border border-edge bg-menu px-3 py-1"
                            >
                              <Text class="text-[11px] font-medium text-ink-secondary">{displayRow().dateLabel ?? ""}</Text>
                            </View>
                          </View>
                        </If>
                        <If when={displayRow().kind === "message" && isEmailRowMessage(displayRow().message)}>
                        <EmailMessageCard
                          row={() => displayRow().message}
                          isPinned={() => displayRow().messages.some((m) => pinnedIdSet().has(m.id))}
                          isHighlighted={() =>
                            displayRow().messages.some(
                              (m) => highlightedMessageId() === m.id || activeMatchId() === m.id,
                            )
                          }
                          showChannelChip={mergedChannels}
                          isMultiEmailThread={isMultiEmailThread}
                          expanded={() => isEmailExpanded(displayRow().message.id)}
                          onToggleExpand={toggleEmailExpand}
                          isLastEmail={() => displayRow().message.id === latestEmailMsgId()}
                          quoteExpanded={() => emailQuoteExpandedIds().has(displayRow().message.id)}
                          onToggleQuote={toggleEmailQuote}
                          detailsOpen={() => emailDetailsPopoverId() === displayRow().message.id}
                          onDetailsOpenChange={(msgId, open) => {
                            if (open) {
                              emailMoreMenuId.set(null);
                              emailDetailsPopoverId.set(msgId);
                            } else if (emailDetailsPopoverId() === msgId) {
                              emailDetailsPopoverId.set(null);
                            }
                          }}
                          moreMenuOpen={() => emailMoreMenuId() === displayRow().message.id}
                          onMoreMenuOpenChange={(msgId, open) => {
                            if (open) {
                              emailDetailsPopoverId.set(null);
                              emailMoreMenuId.set(msgId);
                            } else if (emailMoreMenuId() === msgId) {
                              emailMoreMenuId.set(null);
                            }
                          }}
                          loadedHtml={() => emailHtmlCache()[displayRow().message.id] ?? null}
                          webViewAvailable={webViewAvailable}
                          isActiveWebView={() =>
                            emailReaderModalMsgId() === null && activeEmailWebViewId() === displayRow().message.id
                          }
                          onActivateWebView={(msgId) => {
                            if (emailReaderModalMsgId() === null) activeEmailWebViewId.set(msgId);
                          }}
                          compactMode={() => emailCompactModeIds().has(displayRow().message.id)}
                          onToggleCompactMode={toggleEmailCompactMode}
                          paperMode={() => emailPaperModeMap()[displayRow().message.id] ?? "light"}
                          onTogglePaperMode={toggleEmailPaperMode}
                          imagesAllowedOnce={() => emailAllowImagesMsgIds().has(displayRow().message.id)}
                          onAllowImagesOnce={allowEmailImagesOnce}
                          onAlwaysAllowSenderImages={alwaysAllowEmailSenderImages}
                          onWebViewError={handleEmailWebViewError}
                          onOpenFullscreen={(msgId) => {
                            closeAllPopovers();
                            emailReaderModalMsgId.set(msgId);
                          }}
                          onReplyEmail={handleReplyEmailAction}
                          onCopy={(m) => {
                            closeAllPopovers();
                            void copyMessage(m);
                          }}
                          onTogglePin={(m) => {
                            closeAllPopovers();
                            void togglePin(m);
                          }}
                          onRetryMessage={(m) => { void retryFailedMessage(m); }}
                          accounts={accountMetaMap}
                          resolvedMedia={resolvedMedia}
                          resolvedThumbs={resolvedThumbs}
                          onOpenGallery={openGallery}
                          onOpenAttachmentFile={(att) => {
                            closeAllPopovers();
                            void openAttachmentFileById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                          onSaveAttachment={(att) => {
                            closeAllPopovers();
                            void saveAttachmentById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                          onOpenAttachmentFolder={(att) => {
                            closeAllPopovers();
                            void openAttachmentFolderById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                        />
                        </If>
                        <If when={displayRow().kind === "message" && !isEmailRowMessage(displayRow().message)}>
                        <MessageBubble
                          isClusterContinuation={() => displayRow().isClusterContinuation}
                          isClusterEnd={() => displayRow().isClusterEnd}
                          showChannelChip={mergedChannels}
                          row={() => displayRow().message}
                          collageImages={() => displayRow().collageImages}
                          displayTimestamp={() => displayRow().occurredAt}
                          fallbackChannel={() => activeTarget()?.channel ?? c().channels?.[0]?.channel ?? ""}
                          isGroup={isActiveGroup}
                          isPinned={() => displayRow().messages.some((m) => pinnedIdSet().has(m.id))}
                          isHighlighted={() =>
                            displayRow().messages.some(
                              (m) => highlightedMessageId() === m.id || activeMatchId() === m.id,
                            )
                          }
                          resolvedMedia={resolvedMedia}
                          mediaFailedIds={mediaFailedIds}
                          ensureAttachmentMedia={ensureAttachmentMedia}
                          resolvedThumbs={resolvedThumbs}
                          thumbFailedIds={thumbFailedIds}
                          ensureAttachmentThumb={ensureAttachmentThumb}
                          onRetryAttachmentMedia={retryAttachmentMedia}
                          onOpenGallery={openGallery}
                          onOpenVideo={openVideo}
                          onOpenAttachmentFile={(att) => {
                            closeAllPopovers();
                            void openAttachmentFileById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                          onSaveAttachment={(att) => {
                            closeAllPopovers();
                            void saveAttachmentById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                          onOpenAttachmentFolder={(att) => {
                            closeAllPopovers();
                            void openAttachmentFolderById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
                          }}
                          onReply={(m) => {
                            closeAllPopovers();
                            replyingTo.set(m);
                            focusComposer();
                          }}
                          reactionPickerOpen={() => activeReactionMessageId() === displayRow().message.id}
                          onReactionPickerOpenChange={setReactionPickerOpen}
                          onToggleReaction={(m, code, active) => { void toggleReaction(m, code, active); }}
                          reactionActorsKey={activeReactionActorsKey}
                          onReactionActorsKeyChange={(k) => {
                            if (k !== null) activeReactionMessageId.set(null);
                            activeReactionActorsKey.set(k);
                          }}
                          onRetryMessage={(m) => { void retryFailedMessage(m); }}
                          onTogglePin={(m) => {
                            closeAllPopovers();
                            void togglePin(m);
                          }}
                          onForward={(m) => {
                            closeAllPopovers();
                            forwardTargetMsg.set(m);
                          }}
                          onRecall={(m) => {
                            closeAllPopovers();
                            recallTargetMsg.set(m);
                          }}
                          onCopy={(m) => {
                            closeAllPopovers();
                            void copyMessage(m);
                          }}
                          onOpenMemberProfile={(target) => {
                            closeAllPopovers();
                            openMemberProfile(target);
                          }}
                          onJumpToMessage={(targetId) => {
                            closeAllPopovers();
                            void jumpToMessage(targetId);
                          }}
                          fallbackAvatarUrl={() => c().avatarUrl ?? null}
                          fallbackConversationTitle={() => c().title}
                          onSendBirthdayWish={() => {
                            closeAllPopovers();
                            draft.set("Chúc mừng sinh nhật!");
                            focusComposer();
                          }}
                        />
                        </If>
                        </>
                      )}
                    </List>
                  </View>
                  <If when={!isAtBottom() || unreadBelowCount() > 0}>
                    <View class="absolute bottom-3 right-4">
                      <Base
                        testID="chat-scroll-bottom-btn"
                        accessibilityLabel="Cuộn xuống tin mới nhất"
                        tooltip={<Tooltip text="Cuộn xuống tin mới nhất" placement="left" />}
                        onPress={() => {
                          scrollToBottom(true);
                          const cur = current();
                          if (cur) markRead(cur, true);
                        }}
                        class={unreadBelowCount() > 0
                          ? "cursor-pointer flex-row items-center gap-1.5 rounded-full border-[0.5px] border-unread-pill bg-unread-pill px-3 py-2 shadow-md transition-opacity duration-150 ease-out hover:opacity-90 active:opacity-80"
                          : `cursor-pointer h-9 w-9 flex-row items-center justify-center gap-1.5 rounded-full border-[0.5px] border-edge bg-panel shadow-md ${PRESS}`}
                      >
                        <If when={unreadBelowCount() > 0}>
                          <Text testID="chat-scroll-bottom-badge" class="text-xs font-semibold tabular-nums text-unread-pill-ink">{formatUnreadBelow(unreadBelowCount())}</Text>
                          <Icon name="arrow-down" size={16} class="tint-unread-pill-ink" />
                        </If>
                        <If when={unreadBelowCount() === 0}>
                          <Icon name="arrow-down" size={16} class="tint-ink" />
                        </If>
                      </Base>
                    </View>
                  </If>
                  </View>
                </If>

                {/* Facebook 24h Policy Banner */}
                <Facebook24hPolicyBanner
                  visible={isFacebookThread}
                  lastInboundAt={facebookLastInbound}
                  nowMs={fbNow}
                  selectedTag={fbSelectedTag}
                  onSelectTag={(tag) => {
                    fbSelectedTag.set(tag);
                    dismiss();
                  }}
                />

                {/* OpenMausBot 22px Floating Composer with native anchored Popovers (Emoji/Sticker & Quick Templates) */}
                <ComposerBox
                  draft={draft}
                  sending={sending}
                  pickingFiles={pickingFiles}
                  replyingTo={replyingToFormatted}
                  attachments={attachments}
                  replyTargets={() => c().replyTargets}
                  selectedTargetId={() => activeTarget()?.conversationId ?? null}
                  accounts={accountMetaMap}
                  channelCounts={accountCountsByChannel}
                  stickyWarning={stickyWarning}
                  emailSubject={emailSubject}
                  onEmailSubjectChange={(v) => {
                    emailSubjectDirty.set(true);
                    emailSubject.set(v);
                  }}
                  emailCc={emailCc}
                  onEmailCcChange={(v) => emailCc.set(v)}
                  emojiOpen={emojiPickerOpen}
                  templatesOpen={quickPickerOpen}
                  onDraftChange={handleDraftChange}
                  mentionMembers={() => (isActiveGroup() ? mentionMembers() : [])}
                  onPickMention={pickMention}
                  mentionAll={isZaloGroup}
                  onSend={() => { void send(); }}
                  onCancelReply={() => {
                    replyingTo.set(null);
                    focusComposer();
                  }}
                  onPickAttachments={() => {
                    closeAllPopovers();
                    void pickAttachments();
                  }}
                  onPasteImage={() => {
                    closeAllPopovers();
                    void pasteClipboardImage();
                  }}
                  onPasteFiles={(e) => { void pasteFiles(e); }}
                  onDropFiles={(e) => { void dropFiles(e); }}
                  onRemoveAttachment={(item) => { void removeAttachment(item); }}
                  onToggleEmoji={() => setEmojiPickerOpen(!emojiPickerOpen())}
                  onToggleTemplates={() => setQuickPickerOpen(!quickPickerOpen(), { resetQuery: !quickPickerOpen() })}
                  emojiControl={
                    <EmojiStickerPopover
                      open={emojiPickerOpen}
                      onOpenChange={setEmojiPickerOpen}
                      conversationId={() => activeTarget()?.conversationId ?? null}
                      channel={() => activeTarget()?.channel ?? ""}
                      sending={sending}
                      onInsertEmoji={(emoji) => {
                        draft.set(`${draft()}${emoji}`);
                        focusComposer();
                      }}
                      onSendSticker={(sticker) => { void sendSticker(sticker); }}
                      onClose={() => setEmojiPickerOpen(false)}
                      trigger={
                        <IconButton
                          testID="composer-emoji-btn"
                          icon="smile"
                          label="Biểu tượng & Sticker Zalo"
                          tooltip="Biểu tượng & Sticker Zalo"
                          class={`h-7 w-7 rounded-full ${emojiPickerOpen() ? "bg-ink/10" : ""}`}
                          iconClass={emojiPickerOpen() ? "tint-ink" : "tint-ink-secondary"}
                          onPress={() => {}}
                        />
                      }
                    />
                  }
                  templatesControl={
                    <QuickTemplatesPicker
                      open={quickPickerOpen}
                      onOpenChange={(next) => setQuickPickerOpen(next, { resetQuery: next })}
                      templates={quickTemplates}
                      query={quickPickerQuery}
                      onQuery={(q) => quickPickerQuery.set(q)}
                      onSelect={selectQuickTemplate}
                      onOpenManager={() => {
                        closeQuickPicker();
                        quickManagerOpen.set(true);
                        void loadQuickTemplates();
                      }}
                      onClose={closeQuickPicker}
                      trigger={
                        <IconButton
                          testID="composer-templates-btn"
                          icon="zap"
                          label="Mẫu trả lời nhanh"
                          tooltip="Mẫu trả lời nhanh"
                          class={`h-7 w-7 rounded-full ${quickPickerOpen() ? "bg-ink/10" : ""}`}
                          iconClass={quickPickerOpen() ? "tint-ink" : "tint-ink-secondary"}
                          onPress={() => {}}
                        />
                      }
                    />
                  }
                  onInputRef={(ref) => { composerInput = ref; }}
                  onSelectTarget={(convId) => {
                    closeAllPopovers();
                    selectedTargetId.set(convId);
                    fbSelectedTag.set(null);
                    focusComposer();
                  }}
                />
              </View>
            </View>
          )}
        </If>
      </View>

      {/* Right drawer: profile, members, shared media, pinned messages (closed by default) */}
      <If when={drawerMounted()}>
        <If when={current()}>
          {(c) => (
            <ConversationInfoDrawer
              item={c}
              closing={drawerClosing}
              messages={messages}
              pins={pins}
              isGroup={isActiveGroup}
              isZaloGroup={isZaloGroup}
              conversationId={() => activeTarget()?.conversationId ?? c().conversationId ?? null}
              conversationIds={() => itemConversationIds(c())}
              channel={() => activeTarget()?.channel ?? ""}
              onClose={() => infoDrawerOpen.set(false)}
              onTogglePin={() => { void togglePinConversation(c()); }}
              onToggleMute={() => { void toggleMuteConversation(c()); }}
              onToggleUnread={() => toggleUnreadConversation(c())}
              onSearch={() => threadSearchOpen.set(true)}
              onLeadChanged={(change) => { void handleLeadLinkChanged(change); }}
              onOpenMember={openMemberProfile}
              onMembersChanged={refreshMentionMembers}
              onJumpToMessage={(id) => { void jumpToMessage(id); }}
              onUnpinMessage={(id) => { void unpinById(id); }}
              resolveMedia={(id) => galleryMedia()[id]?.dataUrl ?? null}
              onEnsureMedia={ensureGalleryMediaById}
              mediaError={(id) => galleryMediaErrors()[id] ?? null}
              onSaveImage={(img) => {
                void saveAttachmentById({
                  attachmentId: img.attachmentId,
                  localPath: img.localPath,
                  fileName: img.fileName,
                  whatsapp: isWhatsappMediaAttachment({ remoteUrl: img.remoteUrl }, activeTarget()?.channel ?? singleChannelOf()),
                });
              }}
              onOpenFile={(it) => {
                void openAttachmentFileById({
                  attachmentId: it.attachmentId ?? (typeof it.id === "number" ? it.id : null),
                  localPath: it.localPath,
                  fileName: it.fileName,
                  mimeType: it.mimeType,
                  whatsapp: isWhatsappMediaAttachment({ remoteUrl: it.remoteUrl ?? it.url }, activeTarget()?.channel ?? singleChannelOf()),
                });
              }}
              onSaveFile={(it) => {
                void saveAttachmentById({
                  attachmentId: it.attachmentId ?? (typeof it.id === "number" ? it.id : null),
                  localPath: it.localPath,
                  fileName: it.fileName,
                  mimeType: it.mimeType,
                  whatsapp: isWhatsappMediaAttachment({ remoteUrl: it.remoteUrl ?? it.url }, activeTarget()?.channel ?? singleChannelOf()),
                });
              }}
              onOpenFileFolder={(it) => {
                void openAttachmentFolderById({
                  attachmentId: it.attachmentId ?? (typeof it.id === "number" ? it.id : null),
                  localPath: it.localPath,
                  fileName: it.fileName,
                  mimeType: it.mimeType,
                  whatsapp: isWhatsappMediaAttachment({ remoteUrl: it.remoteUrl ?? it.url }, activeTarget()?.channel ?? singleChannelOf()),
                });
              }}
            />
          )}
        </If>
      </If>

      {/* Modals */}
      <EmailReaderModal
        open={() => emailReaderModalMsgId() !== null}
        message={emailReaderModalMessage}
        loadedHtml={() => {
          const id = emailReaderModalMsgId();
          return id !== null ? (emailHtmlCache()[id] ?? null) : null;
        }}
        webViewAvailable={webViewAvailable}
        compactMode={() => {
          const id = emailReaderModalMsgId();
          return id !== null && emailCompactModeIds().has(id);
        }}
        onToggleCompactMode={toggleEmailCompactMode}
        paperMode={() => {
          const id = emailReaderModalMsgId();
          return id !== null ? (emailPaperModeMap()[id] ?? "light") : "light";
        }}
        onTogglePaperMode={toggleEmailPaperMode}
        imagesAllowedOnce={() => {
          const id = emailReaderModalMsgId();
          return id !== null && emailAllowImagesMsgIds().has(id);
        }}
        onAllowImagesOnce={allowEmailImagesOnce}
        onAlwaysAllowSenderImages={alwaysAllowEmailSenderImages}
        onWebViewError={handleEmailWebViewError}
        pendingLink={emailPendingLink}
        onConfirmLink={confirmEmailLink}
        onCancelLink={cancelEmailLink}
        onReplyEmail={handleReplyEmailAction}
        onCopy={(m) => { void copyMessage(m); }}
        onOpenAttachmentFile={(att) => {
          void openAttachmentFileById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
        }}
        onSaveAttachment={(att) => {
          void saveAttachmentById({ attachmentId: att.id, localPath: att.localPath, fileName: att.fileName, mimeType: att.mimeType });
        }}
        onClose={() => emailReaderModalMsgId.set(null)}
      />
      <NewChatDialog open={newChat()} onClose={() => newChat.set(false)} onStarted={(id) => { void openStarted(id); }} />
      <QuickTemplateManagerModal
        open={quickManagerOpen}
        templates={quickTemplates}
        onClose={() => quickManagerOpen.set(false)}
        onChanged={loadQuickTemplates}
      />
      <ImageGalleryModal
        open={galleryOpen}
        images={reactiveGalleryImages}
        activeIndex={galleryIndex}
        onChangeIndex={(idx) => galleryIndex.set(idx)}
        onClose={() => { galleryOpen.set(false); galleryFallback.set(null); galleryMediaCache.clear(); galleryMediaErrors.set({}); }}
        onSaveImage={(img) => {
          void saveAttachmentById({
            attachmentId: img.attachmentId,
            localPath: img.localPath,
            fileName: img.fileName,
            whatsapp: isWhatsappMediaAttachment({ remoteUrl: img.remoteUrl }, singleChannelOf()),
          });
        }}
        onOpenImageFile={(img) => {
          void openAttachmentFileById({
            attachmentId: img.attachmentId,
            localPath: img.localPath,
            fileName: img.fileName,
            whatsapp: isWhatsappMediaAttachment({ remoteUrl: img.remoteUrl }, singleChannelOf()),
          });
        }}
        onEnsureMedia={ensureGalleryMediaById}
        mediaError={(id) => galleryMediaErrors()[id] ?? null}
        onEnsureThumb={ensureAttachmentThumb}
      />
      <VideoViewerModal
        open={videoViewOpen}
        item={videoViewItem}
        status={videoViewStatus}
        src={videoViewSrc}
        isStream={videoViewIsStream}
        errorMessage={videoViewError}
        onClose={closeVideoViewer}
        onRetry={() => {
          if (videoViewAtt !== null) void loadVideoFile(videoViewAtt, videoViewChannel);
        }}
        onSave={(v) => {
          const ch = videoViewChannel ?? singleChannelOf();
          const whatsapp = isWhatsappMediaAttachment(videoViewAtt, ch);
          return saveAttachmentById({
            attachmentId: v.attachmentId,
            localPath: videoViewLocalPath,
            fileName: v.fileName,
            mimeType: videoViewAtt?.mimeType ?? "video/mp4",
            sizeBytes: v.sizeBytes ?? videoViewAtt?.sizeBytes ?? null,
            whatsapp,
            telegram: !whatsapp && isTelegramMediaChannel(ch),
          });
        }}
        onOpenExternal={(v) => {
          const ch = videoViewChannel ?? singleChannelOf();
          const whatsapp = isWhatsappMediaAttachment(videoViewAtt, ch);
          return openAttachmentFileById({
            attachmentId: v.attachmentId,
            localPath: videoViewLocalPath,
            fileName: v.fileName,
            mimeType: videoViewAtt?.mimeType ?? "video/mp4",
            sizeBytes: v.sizeBytes ?? videoViewAtt?.sizeBytes ?? null,
            whatsapp,
            telegram: !whatsapp && isTelegramMediaChannel(ch),
          });
        }}
      />
      <GroupMemberProfileModal
        open={() => memberProfile() !== null}
        member={memberProfile}
        onClose={() => memberProfile.set(null)}
        onOpenConversation={(convId) => {
          memberProfile.set(null);
          void openStarted(convId);
        }}
        onViewLead={(_leadId) => {
          memberProfile.set(null);
          route.set("leads");
        }}
        onSavedLead={(_leadId) => {
          refreshMentionMembers();
          void refreshInbox();
        }}
        onFriendRequestSent={() => {
          refreshMentionMembers();
        }}
        onMemberEnriched={() => {
          // RS #442: the Zalo worker filled a member's name/avatar: bubbles, @mention list and the inbox pick it up without a jump.
          refreshMentionMembers();
          const open = current();
          if (open) void refreshTimeline(open);
          void refreshInbox();
        }}
      />
      <ForwardConversationDialog
        open={() => forwardTargetMsg() !== null}
        message={forwardTargetMsg}
        inboxItems={() => inbox.items()}
        onClose={() => forwardTargetMsg.set(null)}
        onForwarded={() => { void refreshInbox(); }}
      />
      <ForwardEmailDialog
        open={() => forwardEmailMsg() !== null}
        message={forwardEmailMsg}
        fallbackSubject={threadEmailSubject}
        inboxItems={() => inbox.items()}
        onClose={() => forwardEmailMsg.set(null)}
        onForwarded={(conversationId) => { void openStarted(conversationId); }}
      />
      <RecallMessageModal
        open={() => recallTargetMsg() !== null}
        message={recallTargetMsg}
        onClose={() => recallTargetMsg.set(null)}
        onRecalled={(updated) => {
          messages.set(messages().map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
        }}
      />
      <GroupMembersModal
        open={groupMembersOpen}
        conversationId={() => activeTarget()?.conversationId ?? current()?.conversationId ?? null}
        groupTitle={() => current()?.title ?? ""}
        channel={() => activeTarget()?.channel ?? ""}
        onScanned={refreshMentionMembers}
        onClose={() => { groupMembersOpen.set(false); refreshMentionMembers(); }}
        onImported={() => { void refreshInbox(); refreshMentionMembers(); }}
      />
      <DeleteConversationModal
        open={deleteConvOpen}
        item={current}
        items={batchDeleteItems}
        onClose={() => {
          deleteConvOpen.set(false);
          batchDeleteItems.set([]);
          if (selectMode() && selectedKeys().size === 0) exitSelectMode();
        }}
        onDeleted={(deletedKey) => {
          activeChannelsPerKey.delete(deletedKey);
          if (selectedKeys().has(deletedKey)) {
            const rest = new Set(selectedKeys());
            rest.delete(deletedKey);
            selectedKeys.set(rest);
          }
          if (current()?.key === deletedKey) {
            closeAllPopovers();
            clearMediaCache();
            current.set(null);
            activeChannels.set([]);
          }
          void refreshInbox();
        }}
      />
    </View>
  );
}
