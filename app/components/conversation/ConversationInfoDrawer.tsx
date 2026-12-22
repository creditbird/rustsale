import { cleanup, Clipboard, computed, createMotion, effect, Image, keymap, List, reduceMotion, Scroll, signal, Text, untracked, View } from "nsh";
import { Button as Base } from "nsh/base";
import { ConversationNetwork } from "../../stores/coreBridge";
import { Badge, BLUR_BAR, Button, Icon, IconButton, Input, LoadingState, ROW, type IconName } from "../../ui";
import { deriveSharedMedia, sharedMedia, type SharedKind, type SharedMediaItem } from "../../stores/convListClient";
import {
  mergeGroupMembers,
  needsLocalThumbnail,
  safeMediaUrl,
  type GalleryImageItem,
  type GroupMemberDetail,
  type InboxItem,
  type PinnedMessage,
} from "../../stores/conversationAdv";
import { createThumbnailController, isTelegramMediaChannel, type ThumbnailImage } from "../../stores/mediaSpool";
import { isWhatsappMediaAttachment, isWhatsappMediaUrl } from "../../stores/videoAttachment";
import { scanGroupMembers } from "../../stores/groupMembersScan";
import { hhmm, type TimelineMessage } from "../../stores/format";
import { openExternalUrl } from "../../stores/linkParser";
import { notify, report } from "../../stores/toast";
import { ChannelBadgeRow } from "./ChannelBadge";
import { ConversationAvatar } from "./ConversationAvatar";
import { ImageGalleryModal } from "./ImageGalleryModal";
import { LeadLinkActions, type LeadLinkChange } from "./LeadLinkDialogs";
import { memberRoleLabel, type GroupMemberProfileTarget } from "./GroupMemberProfileModal";

/** RS #426: the width of the right drawer (the brief asks for ~300-320). */
export const INFO_DRAWER_WIDTH = 316;
/** Drawer entrance / exit: 150ms fade + 12px slide from the right edge (<=200ms ceiling). */
const DRAWER_ENTER = { duration: 150, easing: "easeOut" as const, keyframes: { opacity: [0, 1], translateX: [12, 0] } };
const DRAWER_EXIT = { duration: 150, easing: "easeOut" as const, keyframes: { opacity: [1, 0], translateX: [0, 12] } };
const SHARED_PAGE = 30;
/**
 * RS #454: the drawer's own <=320px thumbnail LRU (4 pages of the shared grid). Its entries are ~100 B `file://` URLs;
 * the decoded bitmaps live in NSH's ImageCache. Separate from the screen's 48 so a long grid never evicts the bubbles'.
 */
export const MAX_DRAWER_THUMBS = SHARED_PAGE * 4;

export type SharedTab = "media" | "file" | "link";
export const SHARED_TABS: { id: SharedTab; label: string }[] = [
  { id: "media", label: "Ảnh/Video" },
  { id: "file", label: "Tệp" },
  { id: "link", label: "Liên kết" },
];

export interface ConversationInfoDrawerProps {
  /** The open conversation. */
  item: () => InboxItem;
  /** True during the 150ms exit: the drawer fades and slides out before it unmounts (RS #456). */
  closing?: () => boolean;
  /** The loaded timeline: the fallback source of the shared media while the core has no `sharedMedia` op. */
  messages: () => TimelineMessage[];
  pins: () => PinnedMessage[];
  isGroup: () => boolean;
  isZaloGroup: () => boolean;
  /** The conversation the members belong to (the active reply target). */
  conversationId: () => number | null;
  /** Every conversation behind the row (a customer can have several channels): the scope of the shared media. */
  conversationIds: () => number[];
  channel: () => string;
  onClose: () => void;
  onTogglePin: () => void;
  onToggleMute: () => void;
  /** Marks the conversation unread, or read when it is unread. */
  onToggleUnread: () => void;
  onSearch: () => void;
  onLeadChanged: (change: LeadLinkChange) => void;
  onOpenMember: (target: GroupMemberProfileTarget) => void;
  onJumpToMessage: (messageId: number) => void;
  onUnpinMessage: (messageId: number) => void;
  /** The decoded media of an attachment, when the screen already holds it. */
  resolveMedia: (attachmentId: number) => string | null;
  onEnsureMedia: (attachmentId: number) => void;
  /** RS #554: returns a Vietnamese error message when decryption/fetch failed for `attachmentId`. */
  mediaError?: (attachmentId: number) => string | null;
  onSaveImage: (item: GalleryImageItem) => void;
  onOpenFile: (item: SharedMediaItem) => void;
  onSaveFile?: (item: SharedMediaItem) => void;
  /** RS #438: "Mở thư mục chứa tệp" for a shared file (saves to exports/ without a duplicate, then opens that folder). */
  onOpenFileFolder?: (item: SharedMediaItem) => void;
  /** RS #443: the members were scanned, so the screen reads its `@mention` suggestions again. */
  onMembersChanged?: () => void;
}

const isVideoItem = (it: SharedMediaItem): boolean => `${it.mimeType ?? ""} ${it.mediaType ?? ""} ${it.kind ?? ""}`.toLowerCase().includes("video");

/** The attachment id behind a shared item (`0` when it has none). */
export function sharedAttachmentId(it: SharedMediaItem): number {
  const attId = it.attachmentId ?? (typeof it.id === "number" ? it.id : 0);
  return typeof attId === "number" && Number.isSafeInteger(attId) && attId > 0 ? attId : 0;
}

/** RS #454 / #554: a shared IMAGE whose own `thumbnailUrl` is empty or the original: the grid and the filmstrip use a <=320px file instead (never for un-decrypted WhatsApp E2E media). */
export function sharedWantsThumb(it: SharedMediaItem, channel?: string | null): boolean {
  if (isVideoItem(it)) return false;
  return needsLocalThumbnail(
    {
      id: sharedAttachmentId(it),
      thumbnailUrl: it.thumbnailUrl,
      remoteUrl: it.remoteUrl ?? it.url,
      localPath: it.localPath,
    },
    channel,
  );
}

/** A shared item as a lightbox slide (the lightbox shows images; a video opens as a file instead). */
export function toGalleryItem(
  it: SharedMediaItem,
  resolved: string | null,
  thumbs?: { resolved: Record<number, { dataUrl: string }>; failed: ReadonlySet<number> },
  channel?: string | null,
): GalleryImageItem {
  const attId = it.attachmentId ?? (typeof it.id === "number" ? it.id : 0);
  const rawThumb = safeMediaUrl(it.thumbnailUrl);
  const thumb = isWhatsappMediaUrl(rawThumb) ? null : rawThumb;
  const rawRemote = safeMediaUrl(it.remoteUrl ?? it.url);
  const directRemote = isWhatsappMediaUrl(rawRemote) ? null : rawRemote;
  const isWa = isWhatsappMediaAttachment({ remoteUrl: it.remoteUrl ?? it.url }, channel);
  const isTg = isTelegramMediaChannel(channel);
  // RS #454: the filmstrip cell of an "original used as thumbnail" image shows the <=320px file (or its placeholder); `src` is unchanged.
  let thumbnailSrc = thumb;
  let thumbPending = false;
  if (thumbs !== undefined && sharedWantsThumb(it, channel)) {
    const t = thumbs.resolved[sharedAttachmentId(it)]?.dataUrl;
    if (typeof t === "string" && t !== "") thumbnailSrc = t;
    else if (!thumbs.failed.has(sharedAttachmentId(it))) {
      thumbnailSrc = null;
      thumbPending = true;
    }
  }
  const src = resolved ?? directRemote ?? thumb ?? "";
  return {
    key: `shared-${it.id}`,
    attachmentId: attId > 0 ? attId : null,
    messageId: it.messageId ?? 0,
    src,
    thumbnailSrc,
    ...(thumbPending ? { thumbPending: true } : {}),
    needsFullMedia:
      resolved === null &&
      directRemote === null &&
      (!!it.localPath || isWa || isTg) &&
      (src === "" || (thumb !== null && src === thumb)),
    localPath: it.localPath ?? null,
    remoteUrl: rawRemote,
    fileName: it.fileName ?? `anh-${attId}.jpg`,
    caption: null,
    timestamp: it.occurredAt ?? null,
  };
}

function formatSize(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function SectionTitle(props: { icon: IconName; title: string; count?: () => number | null; testID?: string }) {
  return (
    <View class="flex-row items-center gap-2 px-3 pb-1 pt-4">
      <Icon name={props.icon} size={14} class="tint-ink-secondary" />
      <Text testID={props.testID} class="min-w-0 flex-1 truncate text-xs font-semibold uppercase text-ink-secondary">{props.title}</Text>
      <If when={(props.count?.() ?? null) !== null}>
        <Text class="text-xs tabular-nums text-ink-secondary">{String(props.count?.() ?? 0)}</Text>
      </If>
    </View>
  );
}

/**
 * RS #426: the right drawer of an open conversation (Zalo "Thông tin hội thoại", Telegram "Info"): the profile and quick
 * actions, the group members, the shared media / files / links, and the pinned messages. Closed by default; the screen mounts it
 * only while `infoDrawerOpen()` is true, so a closed drawer costs no widget, no request and no image.
 */
export function ConversationInfoDrawer(props: ConversationInfoDrawerProps) {
  // ---- Group members ----
  const members = signal<GroupMemberDetail[]>([]);
  const membersLoading = signal(false);
  const scanning = signal(false);
  const scanSummary = signal<string | null>(null);
  const scanWarning = signal<string | null>(null);
  const memberQuery = signal("");
  let memberSeq = 0;

  const loadMembers = async (convId: number) => {
    memberSeq += 1;
    const mine = memberSeq;
    membersLoading.set(true);
    try {
      const rows = (await ConversationNetwork.groupMembers(convId)) as GroupMemberDetail[];
      if (mine === memberSeq) members.set(mergeGroupMembers(members(), Array.isArray(rows) ? rows : []));
    } catch (e) {
      if (mine === memberSeq) report(e, { retry: () => { void loadMembers(convId); } });
    } finally {
      if (mine === memberSeq) membersLoading.set(false);
    }
  };

  // The members follow the open group; a direct chat has none.
  effect(() => {
    const convId = props.conversationId();
    const group = props.isGroup();
    memberQuery.set("");
    scanSummary.set(null);
    scanWarning.set(null);
    members.set([]);
    if (group && convId !== null) untracked(() => { void loadMembers(convId); });
    else memberSeq += 1;
  });

  const deepScan = async () => {
    const convId = props.conversationId();
    if (convId === null || scanning()) return;
    scanning.set(true);
    try {
      const out = await scanGroupMembers(convId, props.channel(), members());
      if (props.conversationId() !== convId) return;
      members.set(out.members);
      scanSummary.set(out.summary);
      scanWarning.set(out.warning);
      props.onMembersChanged?.();
    } catch (e) {
      if (props.conversationId() === convId) report(e, { retry: () => { void deepScan(); } });
    } finally {
      scanning.set(false);
    }
  };

  const filteredMembers = computed(() => {
    const q = memberQuery().trim().toLowerCase();
    const rows = members();
    if (q === "") return rows;
    return rows.filter((m) => `${m.display_name} ${m.external_id ?? ""} ${m.lead_name ?? ""}`.toLowerCase().includes(q));
  });
  const memberTotal = () => {
    const loaded = members().length;
    if (loaded > 0) return loaded;
    const it = props.item();
    return it.memberCount ?? it.participantCount ?? 0;
  };
  const roleBadge = (m: GroupMemberDetail): string | null => {
    const label = memberRoleLabel(m.participant_role);
    return label === "Trưởng nhóm" || label === "Phó nhóm" ? label : null;
  };
  const openMember = (m: GroupMemberDetail) => {
    props.onOpenMember({
      conversationId: props.conversationId() ?? 0,
      channel: props.channel(),
      identityId: m.identity_id,
      externalId: m.external_id,
      displayName: m.display_name,
      avatarUrl: m.avatar_url,
      participantRole: m.participant_role,
      leadId: m.lead_id,
      leadName: m.lead_name,
    });
  };

  // ---- Shared media / files / links ----
  const sharedTab = signal<SharedTab>("media");
  const shared = signal<SharedMediaItem[]>([]);
  const sharedTotal = signal(0);
  const sharedHasMore = signal(false);
  const sharedOffset = signal(0);
  const sharedLoading = signal(false);
  const sharedLocal = signal(false);
  const galleryOpen = signal(false);
  const galleryIndex = signal(0);
  let sharedSeq = 0;

  const kindOf = (t: SharedTab): SharedKind => t;

  const loadShared = async (reset: boolean) => {
    const kind = kindOf(sharedTab());
    const ids = props.conversationIds();
    if (reset) {
      sharedSeq += 1;
      shared.set([]);
      sharedTotal.set(0);
      sharedHasMore.set(false);
      sharedOffset.set(0);
      sharedLocal.set(false);
    }
    const mine = sharedSeq;
    const fromTimeline = () => {
      const rows = deriveSharedMedia(props.messages(), kind);
      sharedLocal.set(true);
      shared.set(rows);
      sharedTotal.set(rows.length);
      sharedHasMore.set(false);
    };
    if (ids.length === 0) { fromTimeline(); return; }
    sharedLoading.set(true);
    try {
      const page = await sharedMedia({ conversationIds: ids, kind, limit: SHARED_PAGE, offset: reset ? 0 : sharedOffset() });
      if (mine !== sharedSeq) return;
      if (page === null) {
        fromTimeline();
      } else {
        shared.set(reset ? page.items : [...shared(), ...page.items]);
        sharedTotal.set(page.total);
        sharedHasMore.set(page.hasMore);
        sharedOffset.set(page.nextOffset);
      }
    } catch (e) {
      if (mine === sharedSeq) report(e, { retry: () => { void loadShared(true); } });
    } finally {
      if (mine === sharedSeq) sharedLoading.set(false);
    }
  };

  // A tab or another conversation starts the shared list over.
  effect(() => {
    props.item().key;
    sharedTab();
    untracked(() => { void loadShared(true); });
  });

  // RS #454: the grid cells and the lightbox filmstrip show <=320px thumbnail files, never the full-size original.
  const drawerThumbs = signal<Record<number, ThumbnailImage>>({});
  const drawerThumbFailed = signal<Set<number>>(new Set());
  const thumbCache = createThumbnailController({
    fetchThumb: (attId, localPath) =>
      ConversationNetwork.attachmentThumbnail(attId, localPath ?? null, { maxEdge: 320 }) as Promise<ThumbnailImage | null>,
    onResolvedChange: (entries) => drawerThumbs.set(entries),
    onFailedChange: (failedIds) => drawerThumbFailed.set(failedIds),
    maxEntries: MAX_DRAWER_THUMBS,
  });
  cleanup(() => thumbCache.clear());
  // Another conversation: drop the old conversation's thumbnails (and ignore its late answers) before the new grid loads.
  effect(() => {
    props.item().key;
    untracked(() => thumbCache.clear());
  });
  // One request per image of the loaded grid, in list order (the worker answers from its cache after the first run).
  // Reads `shared()` only: an eviction never re-requests in a loop.
  effect(() => {
    if (sharedTab() !== "media") return;
    const rows = shared();
    const ch = props.channel();
    untracked(() => {
      let n = 0;
      for (const it of rows) {
        if (n >= MAX_DRAWER_THUMBS) break;
        const attId = sharedAttachmentId(it);
        if (sharedWantsThumb(it, ch)) {
          n += 1;
          thumbCache.ensure(attId, it.localPath ?? null);
          continue;
        }
        // RS #554: WhatsApp E2E images without a safe inline thumbnail decrypt through `onEnsureMedia` (never `mmg.whatsapp.net`).
        if (!isVideoItem(it) && attId > 0 && isWhatsappMediaAttachment({ remoteUrl: it.remoteUrl ?? it.url }, ch)) {
          const rawThumb = safeMediaUrl(it.thumbnailUrl);
          const safeThumb = rawThumb !== null && !isWhatsappMediaUrl(rawThumb) ? rawThumb : null;
          if (safeThumb === null && props.resolveMedia(attId) === null) {
            n += 1;
            props.onEnsureMedia(attId);
          }
        }
      }
    });
  });
  /** The grid cell's source: decrypted/cached media or thumbnail file; never raw encrypted `*.whatsapp.net` ciphertext. */
  const tileSrc = (it: SharedMediaItem): string | null => {
    const attId = sharedAttachmentId(it);
    const ch = props.channel();
    if (sharedWantsThumb(it, ch)) {
      const t = drawerThumbs()[attId]?.dataUrl;
      if (typeof t === "string" && t !== "") return t;
      if (!drawerThumbFailed().has(attId)) return null;
    }
    const resolved = attId > 0 ? props.resolveMedia(attId) : null;
    if (resolved !== null && resolved !== "") return resolved;
    const rawThumb = safeMediaUrl(it.thumbnailUrl);
    if (rawThumb !== null && !isWhatsappMediaUrl(rawThumb)) return rawThumb;
    const rawRemote = safeMediaUrl(it.remoteUrl ?? it.url);
    return rawRemote !== null && !isWhatsappMediaUrl(rawRemote) ? rawRemote : null;
  };

  const galleryItems = computed<GalleryImageItem[]>(() => {
    const ch = props.channel();
    return shared()
      .filter((it) => !isVideoItem(it))
      .map((it) => {
        const attId = it.attachmentId ?? (typeof it.id === "number" ? it.id : 0);
        return toGalleryItem(
          it,
          attId > 0 ? props.resolveMedia(attId) : null,
          { resolved: drawerThumbs(), failed: drawerThumbFailed() },
          ch,
        );
      });
  });

  const openShared = (it: SharedMediaItem) => {
    if (isVideoItem(it)) {
      props.onOpenFile(it);
      return;
    }
    const idx = shared().filter((x) => !isVideoItem(x)).findIndex((x) => x.id === it.id);
    galleryIndex.set(idx < 0 ? 0 : idx);
    galleryOpen.set(true);
  };

  const unread = () => props.item().unreadCount > 0;

  // RS #442: Esc closes the drawer (like a production chat app) unless the image lightbox on top of it is open
  // (the lightbox's own Escape closes that first). The close button stays the pointer path.
  effect(() => {
    const unbind = keymap.bind(
      {
        escape: () => {
          if (galleryOpen()) return;
          props.onClose();
        },
      },
      { scope: "app", when: "notEditing" },
    );
    return () => {
      unbind();
    };
  });

  // 150ms entrance + exit on the UI thread (`Dialog`/`View` have no `startingClass`); settles at once under reduceMotion().
  const slide = createMotion({ enter: DRAWER_ENTER });
  // RS #456 B1: reopening inside the 150ms exit never remounts the drawer, so a `closing -> open` edge must replay the
  // entrance (or settle at once under reduceMotion()); otherwise the panel stays at the exit's last frame (opacity 0).
  // `phase` (also the root's `accessibilityValue`) is "leaving" from the exit's start until an entrance finishes, which
  // lets a test see a drawer stuck on the exit's last frame; the pixels are not readable headless.
  const phase = signal<"shown" | "leaving">("shown");
  let wasClosing = false;
  effect(() => {
    const closing = props.closing?.() ?? false;
    if (closing && !reduceMotion()) {
      phase.set("leaving");
      void slide.play(DRAWER_EXIT);
    } else if (!closing && wasClosing) {
      if (reduceMotion()) {
        slide.reset();
        phase.set("shown");
      } else {
        void slide.play(DRAWER_ENTER).then((r) => {
          if (r.finished) phase.set("shown");
        });
      }
    }
    wasClosing = closing;
  });

  return (
    <View testID="conv-info-drawer" accessibilityValue={{ text: phase() }} class="min-h-0 shrink-0 border-l-[0.5px] border-edge bg-panel" style={{ ...slide.style, width: INFO_DRAWER_WIDTH }}>
      <View testID="conv-info-drawer-header" class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-edge bg-panel/94 px-4 py-3" style={{ backdropFilter: BLUR_BAR }}>
        <Text class="text-[15px] font-semibold text-ink">Thông tin hội thoại</Text>
        <IconButton testID="conv-info-drawer-close" icon="x" label="Đóng thông tin hội thoại" onPress={() => props.onClose()} />
      </View>
      <Scroll testID="conv-info-drawer-scroll" class="min-h-0 flex-1">
        <View class="pb-6">
          {/* 1. Profile & quick actions */}
          <View class="items-center gap-2 px-4 pb-2 pt-4">
            <ConversationAvatar item={props.item} size={64} testID="drawer-avatar" />
            <Text testID="drawer-title" class="max-w-full truncate text-[16px] font-semibold text-ink">{props.item().title}</Text>
            <ChannelBadgeRow channels={props.item().channels} replyTargets={props.item().replyTargets} size="xs" testIDPrefix="drawer-channel-badge" />
            <If when={props.item().isMuted === true}>
              <Badge testID="drawer-muted-badge" label="Đã tắt thông báo" tone="warning" />
            </If>
          </View>
          <View class="gap-0.5 px-2">
            <Base testID="drawer-pin-btn" accessibilityLabel={props.item().isPinned === true ? "Bỏ ghim hội thoại" : "Ghim hội thoại"} onPress={() => props.onTogglePin()} class={`flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
              <Icon name={props.item().isPinned === true ? "pin-off" : "pin"} size={16} class="tint-ink" />
              <Text class="text-[13px] text-ink">{props.item().isPinned === true ? "Bỏ ghim hội thoại" : "Ghim hội thoại"}</Text>
            </Base>
            <Base testID="drawer-mute-btn" accessibilityLabel={props.item().isMuted === true ? "Bật lại thông báo" : "Tắt thông báo"} onPress={() => props.onToggleMute()} class={`flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
              <Icon name={props.item().isMuted === true ? "bell" : "bell-off"} size={16} class="tint-ink" />
              <Text class="text-[13px] text-ink">{props.item().isMuted === true ? "Bật lại thông báo" : "Tắt thông báo"}</Text>
            </Base>
            <Base testID="drawer-search-btn" accessibilityLabel="Tìm trong hội thoại" onPress={() => props.onSearch()} class={`flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
              <Icon name="search" size={16} class="tint-ink" />
              <Text class="text-[13px] text-ink">Tìm trong hội thoại</Text>
            </Base>
            <Base testID="drawer-unread-btn" accessibilityLabel={unread() ? "Đánh dấu đã đọc" : "Đánh dấu chưa đọc"} onPress={() => props.onToggleUnread()} class={`flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
              <Icon name={unread() ? "check-check" : "mail-open"} size={16} class="tint-ink" />
              <Text class="text-[13px] text-ink">{unread() ? "Đánh dấu đã đọc" : "Đánh dấu chưa đọc"}</Text>
            </Base>
            <View testID="drawer-lead" class="px-3 pt-1">
              <LeadLinkActions item={props.item} onChanged={props.onLeadChanged} />
            </View>
          </View>

          {/* 2. Group members */}
          <If when={props.isGroup()}>
            <View testID="drawer-members">
              <SectionTitle icon="users" title="Thành viên nhóm" count={memberTotal} testID="drawer-members-title" />
              <View class="gap-2 px-3">
                <Input testID="drawer-member-search" variant="search" value={memberQuery()} onValue={(v) => memberQuery.set(v)} placeholder="Tìm thành viên" />
                <Button testID="drawer-deep-scan-btn" size="sm" variant="secondary" icon="refresh-cw" label={scanning() ? "Đang quét…" : props.isZaloGroup() ? "Quét sâu thành viên" : "Làm mới thành viên"} disabled={scanning()} onPress={() => { void deepScan(); }} />
                <If when={scanSummary() !== null}>
                  <Text testID="drawer-scan-summary" class="text-xs text-ink-secondary">{scanSummary() ?? ""}</Text>
                </If>
                <If when={scanWarning() !== null}>
                  <View testID="drawer-scan-warning" class="flex-row items-start gap-2 rounded-[8px] border border-warning/40 bg-warning/10 px-2.5 py-2">
                    <Icon name="triangle-alert" size={14} class="tint-warning mt-0.5" />
                    <Text class="min-w-0 flex-1 text-xs text-ink">{scanWarning() ?? ""}</Text>
                  </View>
                </If>
                <If when={membersLoading() && members().length === 0}><LoadingState rows={3} /></If>
                <If when={!membersLoading() && filteredMembers().length === 0}>
                  <Text testID="drawer-members-empty" class="py-2 text-xs text-ink-secondary">{memberQuery().trim() === "" ? "Chưa có thông tin thành viên." : "Không có thành viên khớp."}</Text>
                </If>
                <If when={filteredMembers().length > 0}>
                <List testID="drawer-member-list" each={filteredMembers()} keyExtractor={(m) => m.identity_id !== null ? `id-${m.identity_id}` : `ext-${m.external_id ?? m.display_name}`} estimatedItemSize={44} style={{ height: Math.min(260, Math.max(48, filteredMembers().length * 46)) }}>
                  {(m) => (
                    <Base testID={`drawer-member-${m().identity_id ?? m().external_id ?? m().display_name}`} accessibilityLabel={m().display_name} onPress={() => openMember(m())} class={`flex-row items-center gap-2 px-2 py-1.5 ${ROW}`}>
                      <Text class="min-w-0 flex-1 truncate text-[13px] text-ink">{m().display_name}</Text>
                      <If when={roleBadge(m()) !== null}>
                        <Badge label={roleBadge(m()) ?? ""} tone="accent" />
                      </If>
                      <If when={m().lead_id !== null}>
                        <Badge label={m().lead_name || "Đã là khách"} tone="success" />
                      </If>
                    </Base>
                  )}
                </List>
                </If>
              </View>
            </View>
          </If>

          {/* 3. Shared media / files / links */}
          <View testID="drawer-shared">
            <SectionTitle icon="image" title="Ảnh, tệp, liên kết" testID="drawer-shared-title" />
            <View class="flex-row gap-1 px-3 pb-2">
              <Each of={SHARED_TABS} key={(t) => t.id}>
                {(t) => (
                  <Base
                    testID={`drawer-shared-tab-${t().id}`}
                    selected={sharedTab() === t().id}
                    accessibilityLabel={t().label}
                    onPress={() => sharedTab.set(t().id)}
                    class="group cursor-pointer rounded-full border border-edge px-3 py-1 transition-colors duration-150 ease-out hover:bg-ink/6 selected:border-transparent selected:bg-ink/8"
                  >
                    <Text class="text-xs font-medium text-ink-secondary group-selected:text-ink">{t().label}</Text>
                  </Base>
                )}
              </Each>
            </View>
            <If when={sharedLoading() && shared().length === 0}><LoadingState rows={2} /></If>
            <If when={!sharedLoading() && shared().length === 0}>
              <Text testID="drawer-shared-empty" class="px-3 py-2 text-xs text-ink-secondary">
                {sharedTab() === "media" ? "Chưa có ảnh hoặc video." : sharedTab() === "file" ? "Chưa có tệp." : "Chưa có liên kết."}
              </Text>
            </If>
            <If when={sharedTab() === "media" && shared().length > 0}>
              <View testID="drawer-shared-grid" class="flex-row flex-wrap gap-1 px-3">
                <Each of={shared()} key={(it) => String(it.id)}>
                  {(it) => (
                    <Base testID={`drawer-shared-media-${it().id}`} accessibilityLabel={it().fileName ?? "Ảnh"} onPress={() => openShared(it())} class="h-[92px] w-[92px] cursor-pointer overflow-hidden rounded-[8px] bg-inset transition-opacity duration-150 ease-out hover:opacity-90">
                      <If when={tileSrc(it()) !== null}>
                        <Image src={tileSrc(it()) ?? ""} style={{ width: 92, height: 92, objectFit: "cover" }} />
                      </If>
                      <If when={tileSrc(it()) === null}>
                        <View class="h-full w-full items-center justify-center"><Icon name={isVideoItem(it()) ? "video" : "image"} size={22} class="tint-ink-secondary" /></View>
                      </If>
                      <If when={isVideoItem(it())}>
                        <View class="absolute bottom-1 right-1 rounded-full bg-ink/60 p-1"><Icon name="video" size={12} class="tint-app" /></View>
                      </If>
                    </Base>
                  )}
                </Each>
              </View>
            </If>
            <If when={sharedTab() === "file" && shared().length > 0}>
              <View testID="drawer-shared-files" class="gap-0.5 px-2">
                <Each of={shared()} key={(it) => String(it.id)}>
                  {(it) => (
                    <View class="flex-row items-center gap-1">
                      <Base testID={`drawer-shared-file-${it().id}`} accessibilityLabel={it().fileName ?? "Tệp"} onPress={() => props.onOpenFile(it())} class={`min-w-0 flex-1 flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
                        <Icon name="file-text" size={16} class="tint-ink-secondary" />
                        <View class="min-w-0 flex-1">
                          <Text class="truncate text-[13px] text-ink">{it().fileName ?? "Tệp đính kèm"}</Text>
                          <Text class="truncate text-xs text-ink-secondary">{formatSize(it().sizeBytes)}</Text>
                        </View>
                      </Base>
                      <IconButton
                        testID={`drawer-shared-file-open-${it().id}`}
                        icon="external-link"
                        label="Mở tệp"
                        tooltip="Mở tệp"
                        iconSize={14}
                        onPress={() => props.onOpenFile(it())}
                      />
                      <If when={props.onOpenFileFolder !== undefined}>
                        <IconButton
                          testID={`drawer-shared-file-folder-${it().id}`}
                          icon="folder-open"
                          label="Mở thư mục chứa tệp"
                          tooltip="Mở thư mục chứa tệp"
                          iconSize={14}
                          onPress={() => props.onOpenFileFolder?.(it())}
                        />
                      </If>
                      <If when={props.onSaveFile !== undefined}>
                        <IconButton
                          testID={`drawer-shared-file-save-${it().id}`}
                          icon="download"
                          label="Lưu tệp"
                          tooltip="Lưu tệp"
                          iconSize={14}
                          onPress={() => props.onSaveFile?.(it())}
                        />
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={sharedTab() === "link" && shared().length > 0}>
              <View testID="drawer-shared-links" class="gap-0.5 px-2">
                <Each of={shared()} key={(it) => String(it.id)}>
                  {(it) => (
                    <View class="flex-row items-center gap-1">
                      <Base testID={`drawer-shared-link-${it().id}`} accessibilityLabel={it().title ?? it().url ?? "Liên kết"} onPress={() => { const u = it().url; if (u) void openExternalUrl(u); }} class={`min-w-0 flex-1 flex-row items-center gap-3 px-3 py-2 ${ROW}`}>
                        <Icon name="link" size={16} class="tint-accent" />
                        <View class="min-w-0 flex-1">
                          <Text class="truncate text-[13px] text-ink">{it().title ?? it().url ?? ""}</Text>
                          <Text class="truncate text-xs text-ink-secondary">{it().url ?? ""}</Text>
                        </View>
                      </Base>
                      <IconButton
                        testID={`drawer-shared-link-copy-${it().id}`}
                        icon="copy"
                        label="Sao chép liên kết"
                        tooltip="Sao chép liên kết"
                        iconSize={14}
                        onPress={() => {
                          const u = (it().url ?? "").trim();
                          if (u !== "") {
                            void Clipboard.writeText(u).then(() => notify("Đã sao chép liên kết.", "success")).catch((e) => report(e));
                          }
                        }}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
            <If when={sharedHasMore()}>
              <View class="px-3 pt-2">
                <Button testID="drawer-shared-more" size="sm" variant="secondary" label={sharedLoading() ? "Đang tải…" : "Tải thêm"} disabled={sharedLoading()} onPress={() => { void loadShared(false); }} />
              </View>
            </If>
          </View>

          {/* 4. Pinned messages */}
          <View testID="drawer-pins">
            <SectionTitle icon="pin" title="Tin nhắn đã ghim" count={() => props.pins().length} testID="drawer-pins-title" />
            <If when={props.pins().length === 0}>
              <Text testID="drawer-pins-empty" class="px-3 py-2 text-xs text-ink-secondary">Chưa ghim tin nhắn nào.</Text>
            </If>
            <View class="gap-0.5 px-2">
              <Each of={props.pins()} key={(p) => String(p.messageId)}>
                {(p) => (
                  <View class="flex-row items-center gap-1">
                    <Base testID={`drawer-pin-${p().messageId}`} accessibilityLabel="Đến tin nhắn đã ghim" onPress={() => props.onJumpToMessage(p().messageId)} class={`min-w-0 flex-1 px-3 py-2 ${ROW}`}>
                      <Text class="truncate text-xs font-medium text-ink-secondary">{p().senderName ?? "Tin nhắn"}</Text>
                      <Text class="truncate text-[13px] text-ink">{p().messageText ?? "[Tệp đính kèm]"}</Text>
                      <Text class="text-[11px] text-ink-secondary">{hhmm(p().pinnedAt)}</Text>
                    </Base>
                    <IconButton testID={`drawer-unpin-${p().messageId}`} icon="pin-off" label="Bỏ ghim tin nhắn" onPress={() => props.onUnpinMessage(p().messageId)} />
                  </View>
                )}
              </Each>
            </View>
          </View>
        </View>
      </Scroll>
      <ImageGalleryModal
        open={() => galleryOpen()}
        images={galleryItems}
        activeIndex={galleryIndex}
        onChangeIndex={(i) => galleryIndex.set(i)}
        onClose={() => galleryOpen.set(false)}
        onSaveImage={(img) => props.onSaveImage(img)}
        onOpenImageFile={(img) => { const it = shared().find((x) => `shared-${x.id}` === img.key); if (it) props.onOpenFile(it); }}
        onEnsureMedia={(id) => props.onEnsureMedia(id)}
        mediaError={props.mediaError}
        onEnsureThumb={(id, localPath) => thumbCache.ensure(id, localPath ?? null)}
      />
    </View>
  );
}
