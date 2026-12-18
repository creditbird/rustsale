import { Clipboard, effect, Image, signal, Text, View, type JSX } from "nsh";
import { Button as Base } from "nsh/base";
import {
  ConversationNetwork,
  Conversations,
  type EnrichZaloMemberResult,
  type SendZaloFriendRequestResult,
} from "../../stores/coreBridge";
import {
  channelDisplayLabel,
  normalizeChannelKey,
  type GroupMemberDetail,
  type InboxItem,
  type NormalizedChannel,
} from "../../stores/conversationAdv";
import { accountLabel, type DirectChatAccount } from "../../stores/inboxFilter";
import { notify, report } from "../../stores/toast";
import { Badge, Button, IconButton, Input, Modal, ROW } from "../../ui";
import { ChannelBadge } from "./ChannelBadge";

export interface GroupMemberProfileTarget {
  conversationId: number;
  channel: string;
  accountId?: number | null;
  identityId: number | null;
  externalId: string | null;
  displayName: string;
  avatarUrl?: string | null;
  participantRole?: string | null;
  leadId?: number | null;
  leadName?: string | null;
}

export interface GroupMemberProfileModalProps {
  open: () => boolean;
  member: () => GroupMemberProfileTarget | null;
  onClose: () => void;
  onOpenConversation?: (conversationId: number) => void;
  onViewLead?: (leadId: number) => void;
  onSavedLead?: (leadId: number | null) => void;
  onSendFriendRequest?: (member: GroupMemberProfileTarget) => Promise<void> | void;
  onFriendRequestSent?: (result: SendZaloFriendRequestResult, member: GroupMemberProfileTarget) => void;
  /** RS #442: the Zalo worker filled this member's name/avatar/phone: the caller refreshes the member list and the timeline names. */
  onMemberEnriched?: (result: EnrichZaloMemberResult, member: GroupMemberProfileTarget) => void;
}

function cleanText(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function stripLeadingAt(name: string): string {
  return name.trim().replace(/^@+/, "").trim().toLowerCase();
}

/** Finds the matching `GroupMemberDetail` row returned by `ConversationNetwork.groupMembers`. */
export function matchGroupMember(
  list: GroupMemberDetail[],
  target: GroupMemberProfileTarget,
): GroupMemberDetail | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  if (typeof target.identityId === "number") {
    const byId = list.find((m) => m.identity_id === target.identityId);
    if (byId) return byId;
  }
  const ext = cleanText(target.externalId).toLowerCase();
  if (ext !== "") {
    const byExt = list.find((m) => cleanText(m.external_id).toLowerCase() === ext);
    if (byExt) return byExt;
  }
  const name = stripLeadingAt(target.displayName);
  if (name !== "") {
    const byName = list.find((m) => stripLeadingAt(m.display_name) === name);
    if (byName) return byName;
  }
  return null;
}

/** Merges base target fields with hydrated `GroupMemberDetail` data from the core. */
export function mergeMemberProfile(
  target: GroupMemberProfileTarget,
  detail: GroupMemberDetail | null,
): GroupMemberProfileTarget {
  if (!detail) return target;
  return {
    ...target,
    identityId: detail.identity_id ?? target.identityId,
    externalId: cleanText(detail.external_id) || target.externalId,
    displayName: cleanText(detail.display_name) || target.displayName,
    avatarUrl: cleanText(detail.avatar_url) || target.avatarUrl || null,
    participantRole: cleanText(detail.participant_role) || target.participantRole || null,
    leadId: detail.lead_id ?? target.leadId ?? null,
    leadName: cleanText(detail.lead_name) || target.leadName || null,
  };
}

/** Human-readable Vietnamese role label for a group participant. */
export function memberRoleLabel(role: string | null | undefined): string {
  const r = cleanText(role).toLowerCase();
  if (r === "" || r === "member") return "Thành viên";
  if (r === "owner" || r === "creator") return "Trưởng nhóm";
  if (r === "admin" || r === "deputy") return "Phó nhóm";
  return cleanText(role);
}

/** Channel-aware label for the member's external identifier field. */
export function memberExternalIdLabel(channel: string): string {
  const ch = normalizeChannelKey(channel);
  if (ch === "whatsapp") return "Số điện thoại / JID";
  if (ch === "messenger") return "Messenger ID";
  if (ch === "email") return "Email";
  return "UID / SĐT";
}

/** Up to 2 uppercase initials for the fallback avatar circle. */
export function memberInitials(name: string | null | undefined): string {
  const parts = cleanText(name).replace(/^@+/, "").split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[parts.length - 1][0] ?? ""}`.toUpperCase();
}

function isNonGroupItem(item: InboxItem): boolean {
  if (item.kind === "group") return false;
  if (item.replyTargets.length > 0 && item.replyTargets.every((t) => t.conversationKind === "group")) {
    return false;
  }
  return true;
}

function directConversationIdFromItem(item: InboxItem, channel: NormalizedChannel): number | null {
  const directTargets = (item.replyTargets ?? []).filter((t) => t.conversationKind !== "group");
  const sameChannel = directTargets.find((t) => normalizeChannelKey(t.channel) === channel);
  if (sameChannel && sameChannel.conversationId > 0) return sameChannel.conversationId;
  if (typeof item.conversationId === "number" && item.conversationId > 0) {
    const channels = item.channels ?? [];
    if (channels.length === 0 || channels.some((c) => normalizeChannelKey(c.channel) === channel)) {
      return item.conversationId;
    }
  }
  const fallback = directTargets.find((t) => t.conversationId > 0);
  return fallback ? fallback.conversationId : null;
}

function itemMatchesChannel(item: InboxItem, channel: NormalizedChannel): boolean {
  if (channel === "other") return true;
  const inChannels = (item.channels ?? []).some((c) => normalizeChannelKey(c.channel) === channel);
  const inTargets = (item.replyTargets ?? []).some(
    (t) => t.conversationKind !== "group" && normalizeChannelKey(t.channel) === channel,
  );
  return inChannels || inTargets;
}

/**
 * Searches non-group inbox items for an existing 1-1 conversation with `member` on the same channel.
 * Matches by `identityId`, `externalId`, or `leadId` (in priority order).
 */
export function findExistingDirectConversation(
  items: InboxItem[],
  member: GroupMemberProfileTarget,
): number | null {
  const ch = normalizeChannelKey(member.channel);
  const ext = cleanText(member.externalId).toLowerCase();
  const candidates = (Array.isArray(items) ? items : []).filter(
    (item) => isNonGroupItem(item) && itemMatchesChannel(item, ch),
  );

  if (typeof member.identityId === "number") {
    for (const item of candidates) {
      const hit =
        item.identityId === member.identityId ||
        (item.participants ?? []).some((p) => p.identityId === member.identityId);
      if (hit) {
        const convId = directConversationIdFromItem(item, ch);
        if (convId !== null) return convId;
      }
    }
  }

  if (ext !== "") {
    for (const item of candidates) {
      const hit = (item.participants ?? []).some((p) => cleanText(p.externalId).toLowerCase() === ext);
      if (hit) {
        const convId = directConversationIdFromItem(item, ch);
        if (convId !== null) return convId;
      }
    }
  }

  if (typeof member.leadId === "number") {
    for (const item of candidates) {
      if (item.leadId === member.leadId) {
        const convId = directConversationIdFromItem(item, ch);
        if (convId !== null) return convId;
      }
    }
  }

  return null;
}

function phoneHintFromExternalId(channel: string, externalId: string | null): string | null {
  if (normalizeChannelKey(channel) !== "whatsapp") return null;
  const raw = cleanText(externalId).replace(/@.*$/, "");
  const digits = raw.replace(/[^\d+]/g, "");
  return digits.length >= 7 ? digits : null;
}

export type DirectChatResolution =
  | { kind: "existing"; conversationId: number }
  | { kind: "compose"; accounts: DirectChatAccount[]; defaultAccountId: number }
  | { kind: "hint"; message: string };

export const ZALO_MISSING_UID_FRIEND_HINT =
  "Thành viên chưa có Zalo UID. Hãy chạy Quét sâu thành viên nhóm trước khi kết bạn.";

export type ZaloFriendRequestPlan =
  | { kind: "compose"; accounts: DirectChatAccount[]; defaultAccountId: number }
  | { kind: "hint"; message: string };

/** Builds the default Vietnamese Zalo friend-request greeting for a group member. */
export function defaultZaloFriendGreeting(displayName: string | null | undefined): string {
  const name = cleanText(displayName).replace(/^@+/, "").trim();
  return name !== "" ? `Xin chào ${name}, mình kết bạn qua Zalo nhé!` : "Xin chào, mình kết bạn qua Zalo nhé!";
}

/**
 * Resolves connected Zalo accounts for sending a friend request to `profile`:
 * prefers `profile.accountId`, then the first `connected` Zalo account, then the first available Zalo account.
 */
export async function resolveZaloFriendRequest(
  profile: GroupMemberProfileTarget,
): Promise<ZaloFriendRequestPlan> {
  if (cleanText(profile.externalId) === "") {
    return { kind: "hint", message: ZALO_MISSING_UID_FRIEND_HINT };
  }
  const rows = (await Conversations.directChatAccounts()) as DirectChatAccount[];
  const matching = (Array.isArray(rows) ? rows : []).filter(
    (a) => normalizeChannelKey(a.channel) === "zalo",
  );
  if (matching.length === 0) {
    return {
      kind: "hint",
      message: "Chưa có tài khoản Zalo để gửi lời mời kết bạn. Hãy kết nối tài khoản trong Cài đặt.",
    };
  }
  const preferred =
    (typeof profile.accountId === "number"
      ? matching.find((a) => a.id === profile.accountId)
      : undefined) ??
    matching.find((a) => a.connectionStatus === "connected") ??
    matching[0];
  return { kind: "compose", accounts: matching, defaultAccountId: preferred.id };
}

/** Sends a Zalo friend request through `ConversationNetwork.sendZaloFriendRequest` (`rustsale-zalo-worker`). */
export async function sendMemberZaloFriendRequest(
  profile: GroupMemberProfileTarget,
  channelAccountId: number | null,
  message: string,
): Promise<SendZaloFriendRequestResult> {
  const targetUid = cleanText(profile.externalId);
  const greeting = message.trim() || defaultZaloFriendGreeting(profile.displayName);
  const accountId = channelAccountId ?? profile.accountId ?? null;
  const res = (await ConversationNetwork.sendZaloFriendRequest({
    ...(typeof accountId === "number" && accountId > 0 ? { channelAccountId: accountId } : {}),
    ...(typeof profile.conversationId === "number" && profile.conversationId > 0
      ? { conversationId: profile.conversationId }
      : {}),
    targetUid,
    message: greeting,
  })) as SendZaloFriendRequestResult | null;
  return {
    sent: res?.sent ?? true,
    targetUid: res?.targetUid ?? targetUid,
    channelAccountId: res?.channelAccountId ?? (typeof accountId === "number" ? accountId : 0),
  };
}

/** `Unknown`, `Unknown (123)`, empty or the raw UID itself: a name that still needs the Zalo profile lookup. */
export function isWeakMemberName(name: string | null | undefined, externalId: string | null | undefined): boolean {
  const n = cleanText(name).replace(/^@+/, "");
  if (n === "") return true;
  if (/^unknown\b/i.test(n)) return true;
  const ext = cleanText(externalId);
  return ext !== "" && n === ext;
}

/** RS #442: a Zalo member with a UID but no avatar or a placeholder name is enriched from the Zalo profile automatically. */
export function needsZaloEnrichment(profile: GroupMemberProfileTarget | null): boolean {
  if (!profile || normalizeChannelKey(profile.channel) !== "zalo") return false;
  if (cleanText(profile.externalId) === "") return false;
  return cleanText(profile.avatarUrl) === "" || isWeakMemberName(profile.displayName, profile.externalId);
}

/** Asks the Zalo worker to fill name/avatar/phone for the member's UID (`conversationNetwork.enrichZaloMember`). */
export async function enrichZaloMemberProfile(profile: GroupMemberProfileTarget): Promise<EnrichZaloMemberResult | null> {
  const externalId = cleanText(profile.externalId);
  if (externalId === "") return null;
  const res = (await ConversationNetwork.enrichZaloMember({
    conversationId: profile.conversationId > 0 ? profile.conversationId : undefined,
    channelAccountId: typeof profile.accountId === "number" ? profile.accountId : undefined,
    externalId,
  })) as EnrichZaloMemberResult | null | undefined;
  return res && typeof res === "object" ? res : null;
}

/** Loads `ConversationNetwork.groupMembers` and returns the matching member row, if any. */
export async function hydrateMemberProfile(
  target: GroupMemberProfileTarget,
): Promise<GroupMemberDetail | null> {
  const rows = (await ConversationNetwork.groupMembers(target.conversationId)) as GroupMemberDetail[];
  return matchGroupMember(Array.isArray(rows) ? rows : [], target);
}

/** Saves a group member as a CRM Lead and re-queries `groupMembers` to read back the created `lead_id`. */
export async function saveMemberProfileAsLead(
  profile: GroupMemberProfileTarget,
): Promise<{ detail: GroupMemberDetail | null; leadId: number | null }> {
  await ConversationNetwork.importGroupMembers({
    conversation_id: profile.conversationId,
    members: [
      {
        identity_id: profile.identityId,
        external_id: profile.externalId,
        display_name: profile.displayName,
        avatar_url: profile.avatarUrl ?? null,
        phone: phoneHintFromExternalId(profile.channel, profile.externalId),
      },
    ],
    category_ids: [],
    new_category_name: null,
    group_title: "",
    skip_existing: true,
  });
  const detail = await hydrateMemberProfile(profile).catch(() => null);
  return { detail, leadId: detail?.lead_id ?? null };
}

/**
 * Resolves how to open a 1-1 chat with `profile`:
 * 1. Looks up an existing non-group DM in `Conversations.inboxPage(..., 200)`.
 * 2. Otherwise, for Zalo/WhatsApp with an `externalId`, loads `Conversations.directChatAccounts()`.
 * 3. Otherwise (Messenger without DM, Email, missing UID/phone, or no connected channel account), returns a clear hint.
 */
export async function resolveMemberDirectChat(
  profile: GroupMemberProfileTarget,
): Promise<DirectChatResolution> {
  const page = (await Conversations.inboxPage(
    { unreadOnly: false, sort: "recent", reverse: false },
    null,
    200,
  )) as { items?: InboxItem[] } | null;
  const existingConvId = findExistingDirectConversation(page?.items ?? [], profile);
  if (existingConvId !== null) {
    return { kind: "existing", conversationId: existingConvId };
  }

  const ch = normalizeChannelKey(profile.channel);
  const ext = cleanText(profile.externalId);
  if ((ch === "zalo" || ch === "whatsapp") && ext !== "") {
    const rows = (await Conversations.directChatAccounts()) as DirectChatAccount[];
    const matching = (Array.isArray(rows) ? rows : []).filter(
      (a) => normalizeChannelKey(a.channel) === ch,
    );
    if (matching.length === 0) {
      return {
        kind: "hint",
        message: `Chưa có tài khoản ${channelDisplayLabel(ch)} để nhắn tin 1-1. Hãy kết nối tài khoản trong Cài đặt.`,
      };
    }
    const preferred =
      (typeof profile.accountId === "number"
        ? matching.find((a) => a.id === profile.accountId)
        : undefined) ??
      matching.find((a) => a.connectionStatus === "connected") ??
      matching[0];
    return { kind: "compose", accounts: matching, defaultAccountId: preferred.id };
  }

  if (ch === "messenger") {
    return {
      kind: "hint",
      message:
        "Messenger chưa có hội thoại 1-1 sẵn có với thành viên này. Fanpage chỉ gửi tin 1-1 được khi người dùng đã nhắn trực tiếp trước đó.",
    };
  }
  if (ch === "email") {
    return {
      kind: "hint",
      message:
        "Chưa tìm thấy chuỗi Email 1-1 với thành viên này. Bạn có thể sao chép địa chỉ email để liên hệ.",
    };
  }
  return {
    kind: "hint",
    message:
      "Thành viên chưa có UID hoặc số điện thoại để mở nhắn tin 1-1. Hãy chạy Quét sâu danh sách thành viên nhóm rồi thử lại.",
  };
}

/** Sends the initial 1-1 message via `ConversationNetwork.startDirect` and returns the opened `conversationId`. */
export async function startMemberDirectChat(
  profile: GroupMemberProfileTarget,
  channelAccountId: number,
  initialMessage: string,
): Promise<number> {
  const res = (await ConversationNetwork.startDirect({
    channelAccountId,
    phoneOrExternalId: cleanText(profile.externalId),
    displayName: cleanText(profile.displayName) || undefined,
    initialMessage: initialMessage.trim(),
  })) as { conversationId: number };
  return res.conversationId;
}

/**
 * Modal inspecting a group member's profile across Zalo, Facebook Messenger, WhatsApp and Email:
 * hydrates member metadata from `ConversationNetwork.groupMembers`, supports copying UID/phone,
 * viewing or saving as a CRM Lead, opening/starting a 1-1 direct chat, and optional friend request.
 */
export function GroupMemberProfileModal(props: GroupMemberProfileModalProps): JSX.Element {
  const hydrated = signal<GroupMemberDetail | null>(null);
  const loading = signal(false);
  const avatarFailed = signal(false);
  const copied = signal(false);
  const savingLead = signal(false);
  const openingDirect = signal(false);
  const sendingDirect = signal(false);
  const openingFriend = signal(false);
  const sendingFriend = signal(false);
  const friendSent = signal(false);
  const error = signal<string | null>(null);
  const enriched = signal<EnrichZaloMemberResult | null>(null);
  const enriching = signal(false);
  const copiedPhone = signal(false);

  const directComposerOpen = signal(false);
  const directHint = signal<string | null>(null);
  const directAccounts = signal<DirectChatAccount[]>([]);
  const selectedAccountId = signal<number | null>(null);
  const directMessage = signal("");

  const friendComposerOpen = signal(false);
  const friendHint = signal<string | null>(null);
  const friendAccounts = signal<DirectChatAccount[]>([]);
  const selectedFriendAccountId = signal<number | null>(null);
  const friendMessage = signal("");

  let loadSeq = 0;

  const profile = (): GroupMemberProfileTarget | null => {
    const base = props.member();
    if (!base) return null;
    const merged = mergeMemberProfile(base, hydrated());
    const extra = enriched();
    if (!extra) return merged;
    const name = cleanText(extra.displayName);
    const avatar = cleanText(extra.avatarUrl);
    return {
      ...merged,
      displayName: name !== "" && isWeakMemberName(merged.displayName, merged.externalId) ? name : merged.displayName,
      avatarUrl: cleanText(merged.avatarUrl) !== "" ? merged.avatarUrl : avatar !== "" ? avatar : merged.avatarUrl,
      identityId: merged.identityId ?? (typeof extra.identityId === "number" ? extra.identityId : null),
    };
  };
  const phoneText = () => cleanText(enriched()?.phone);

  /** Zalo only, best effort: a failure never breaks the card (the base profile stays usable). */
  const enrichMember = async (target: GroupMemberProfileTarget, mine: number) => {
    if (!needsZaloEnrichment(target)) return;
    enriching.set(true);
    try {
      const res = await enrichZaloMemberProfile(target);
      if (mine !== loadSeq || !res) return;
      enriched.set(res);
      if (res.updated) props.onMemberEnriched?.(res, target);
    } catch {
      // Soft-fail: the worker may be offline or the UID private.
    } finally {
      if (mine === loadSeq) enriching.set(false);
    }
  };

  const loadMemberDetail = async (target: GroupMemberProfileTarget): Promise<GroupMemberDetail | null> => {
    loadSeq += 1;
    const mine = loadSeq;
    loading.set(true);
    try {
      const found = await hydrateMemberProfile(target);
      if (mine !== loadSeq) return null;
      hydrated.set(found);
    } catch {
      // Keep base target metadata usable even if hydration fails.
    } finally {
      if (mine === loadSeq) loading.set(false);
    }
    if (mine !== loadSeq) return null;
    const found = hydrated();
    void enrichMember(mergeMemberProfile(target, found), mine);
    return found;
  };

  effect(() => {
    const open = props.open();
    const target = props.member();
    if (!open || !target) {
      loadSeq += 1;
      hydrated.set(null);
      enriched.set(null);
      enriching.set(false);
      return;
    }
    hydrated.set(null);
    enriched.set(null);
    enriching.set(false);
    copiedPhone.set(false);
    avatarFailed.set(false);
    copied.set(false);
    error.set(null);
    directComposerOpen.set(false);
    directHint.set(null);
    directAccounts.set([]);
    selectedAccountId.set(null);
    directMessage.set("");
    friendComposerOpen.set(false);
    friendHint.set(null);
    friendAccounts.set([]);
    selectedFriendAccountId.set(null);
    friendMessage.set("");
    friendSent.set(false);
    void loadMemberDetail(target);
  });

  const copyPhone = async () => {
    const phone = phoneText();
    if (!phone || copiedPhone()) return;
    try {
      await Clipboard.writeText(phone);
      copiedPhone.set(true);
      setTimeout(() => copiedPhone.set(false), 1600);
      notify("Đã sao chép số điện thoại.", "success");
    } catch (e) {
      const f = report(e);
      error.set(f.message);
    }
  };

  const copyExternalId = async () => {
    const p = profile();
    const ext = cleanText(p?.externalId);
    if (!ext || copied()) return;
    try {
      await Clipboard.writeText(ext);
      copied.set(true);
      setTimeout(() => copied.set(false), 1600);
      notify("Đã sao chép mã định danh.", "success");
    } catch (e) {
      const f = report(e);
      error.set(f.message);
    }
  };

  const saveAsLead = async () => {
    const p = profile();
    if (!p || savingLead()) return;
    savingLead.set(true);
    error.set(null);
    try {
      const res = await saveMemberProfileAsLead(p);
      if (res.detail) hydrated.set(res.detail);
      notify("Đã lưu thành viên thành Khách hàng.", "success");
      props.onSavedLead?.(res.leadId);
    } catch (e) {
      const f = report(e, { retry: () => { void saveAsLead(); } });
      error.set(f.message);
    } finally {
      savingLead.set(false);
    }
  };

  const handleDirectChat = async () => {
    const p = profile();
    if (!p || openingDirect()) return;
    openingDirect.set(true);
    error.set(null);
    directHint.set(null);
    friendComposerOpen.set(false);
    friendHint.set(null);
    try {
      const plan = await resolveMemberDirectChat(p);
      if (plan.kind === "existing") {
        directComposerOpen.set(false);
        props.onOpenConversation?.(plan.conversationId);
        return;
      }
      if (plan.kind === "compose") {
        directAccounts.set(plan.accounts);
        selectedAccountId.set(plan.defaultAccountId);
        directComposerOpen.set(true);
        return;
      }
      directComposerOpen.set(false);
      directHint.set(plan.message);
    } catch (e) {
      const f = report(e, { retry: () => { void handleDirectChat(); } });
      error.set(f.message);
    } finally {
      openingDirect.set(false);
    }
  };

  const sendDirectFirstMessage = async () => {
    const p = profile();
    const acctId = selectedAccountId();
    const ext = cleanText(p?.externalId);
    const text = directMessage().trim();
    if (!p || acctId === null || ext === "" || text === "" || sendingDirect()) return;

    sendingDirect.set(true);
    error.set(null);
    try {
      const conversationId = await startMemberDirectChat(p, acctId, text);
      directMessage.set("");
      directComposerOpen.set(false);
      notify("Đã mở cuộc trò chuyện 1-1.", "success");
      props.onOpenConversation?.(conversationId);
    } catch (e) {
      const f = report(e, { retry: () => { void sendDirectFirstMessage(); } });
      error.set(f.message);
    } finally {
      sendingDirect.set(false);
    }
  };

  const handleFriendRequest = async () => {
    const p = profile();
    if (!p || friendSent() || openingFriend() || sendingFriend()) return;
    error.set(null);
    friendHint.set(null);

    // Backwards-compatible hook for callers/tests supplying a custom callback.
    if (typeof props.onSendFriendRequest === "function") {
      sendingFriend.set(true);
      try {
        await props.onSendFriendRequest(p);
        friendSent.set(true);
      } catch (e) {
        const f = report(e);
        error.set(f.message);
      } finally {
        sendingFriend.set(false);
      }
      return;
    }

    if (normalizeChannelKey(p.channel) !== "zalo") return;
    if (cleanText(p.externalId) === "") {
      friendComposerOpen.set(false);
      friendHint.set(ZALO_MISSING_UID_FRIEND_HINT);
      return;
    }

    directComposerOpen.set(false);
    directHint.set(null);
    openingFriend.set(true);
    try {
      const plan = await resolveZaloFriendRequest(p);
      if (plan.kind === "compose") {
        friendAccounts.set(plan.accounts);
        selectedFriendAccountId.set(plan.defaultAccountId);
        friendMessage.set(defaultZaloFriendGreeting(p.displayName));
        friendComposerOpen.set(true);
      } else {
        friendComposerOpen.set(false);
        friendHint.set(plan.message);
      }
    } catch (e) {
      const f = report(e, { retry: () => { void handleFriendRequest(); } });
      error.set(f.message);
    } finally {
      openingFriend.set(false);
    }
  };

  const submitFriendRequest = async () => {
    const p = profile();
    const acctId = selectedFriendAccountId();
    const ext = cleanText(p?.externalId);
    if (!p || ext === "" || sendingFriend() || friendSent()) return;

    sendingFriend.set(true);
    error.set(null);
    try {
      const res = await sendMemberZaloFriendRequest(p, acctId, friendMessage());
      friendSent.set(true);
      friendComposerOpen.set(false);
      friendHint.set(null);
      notify("Đã gửi lời mời kết bạn Zalo.", "success");
      props.onFriendRequestSent?.(res, p);
    } catch (e) {
      const f = report(e, { retry: () => { void submitFriendRequest(); } });
      error.set(f.message);
    } finally {
      sendingFriend.set(false);
    }
  };

  const hasAvatar = () => cleanText(profile()?.avatarUrl) !== "" && !avatarFailed();
  const hasLead = () => typeof profile()?.leadId === "number" && (profile()?.leadId ?? 0) > 0;
  const externalIdText = () => cleanText(profile()?.externalId);
  const isZaloMember = () => normalizeChannelKey(profile()?.channel) === "zalo";
  const hasCustomFriendHandler = () => typeof props.onSendFriendRequest === "function";
  const canSendFriendRequest = () => isZaloMember() || hasCustomFriendHandler();
  const missingZaloUid = () => isZaloMember() && !hasCustomFriendHandler() && externalIdText() === "";
  const friendButtonLabel = () => {
    if (friendSent()) return "Đã gửi lời mời";
    if (openingFriend()) return "Đang kiểm tra…";
    if (sendingFriend()) return "Đang gửi…";
    return isZaloMember() ? "Kết bạn Zalo" : "Kết bạn";
  };

  return (
    <Modal
      testID="group-member-profile-modal"
      open={props.open() && profile() !== null}
      title="Thông tin thành viên"
      onClose={props.onClose}
      class="m-auto w-[400px] max-w-[92%] rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg transition-opacity duration-150 ease-out"
    >
      <If when={profile() !== null}>
        <View class="gap-4">
          {/* Header: avatar + display name + channel badge + role */}
          <View class="flex-row items-center gap-3">
            <If when={hasAvatar()}>
              <Image
                testID="member-profile-avatar"
                src={cleanText(profile()?.avatarUrl)}
                accessibilityLabel={profile()?.displayName || "Ảnh đại diện thành viên"}
                style={{ width: 56, height: 56, objectFit: "cover" }}
                class="rounded-full border border-edge"
                onError={() => avatarFailed.set(true)}
              />
            </If>
            <If when={!hasAvatar()}>
              <View
                testID="member-profile-avatar-fallback"
                class="h-14 w-14 items-center justify-center rounded-full border border-edge bg-inset"
              >
                <Text class="text-[16px] font-semibold text-ink-secondary">
                  {memberInitials(profile()?.displayName)}
                </Text>
              </View>
            </If>

            <View class="min-w-0 flex-1 gap-1">
              <Text testID="member-profile-name" class="truncate text-[16px] font-semibold text-ink">
                {cleanText(profile()?.displayName) || "Thành viên nhóm"}
              </Text>
              <View class="flex-row flex-wrap items-center gap-1.5">
                <ChannelBadge
                  channel={profile()?.channel ?? "other"}
                  size="sm"
                  testID="member-profile-channel"
                />
                <View class="rounded-full bg-ink/8 px-2 py-0.5">
                  <Text testID="member-profile-role" class="text-xs font-medium text-ink-secondary">
                    {memberRoleLabel(profile()?.participantRole)}
                  </Text>
                </View>
                <Badge
                  testID="member-profile-crm-status"
                  label={hasLead() ? (cleanText(profile()?.leadName) || `Khách hàng #${profile()?.leadId}`) : "Chưa là khách hàng"}
                  tone={hasLead() ? "success" : "neutral"}
                />
              </View>
            </View>
          </View>

          {/* Quick actions right under the header: one tap each, guarded against double taps by their busy state */}
          <View testID="member-profile-quick-actions" class="flex-row flex-wrap items-center gap-2">
            <Button
              testID="member-profile-direct-chat"
              size="sm"
              variant="secondary"
              icon="message-circle"
              label={openingDirect() ? "Đang kiểm tra…" : "Nhắn tin riêng"}
              tooltip="Mở hoặc bắt đầu hội thoại 1-1"
              disabled={openingDirect() || sendingDirect()}
              onPress={() => { void handleDirectChat(); }}
            />
            <If when={canSendFriendRequest()}>
              <Button
                testID="member-profile-friend-request"
                size="sm"
                variant={friendSent() ? "secondary" : "primary"}
                icon={friendSent() ? "check" : "user-plus"}
                label={friendButtonLabel()}
                tooltip={
                  missingZaloUid()
                    ? ZALO_MISSING_UID_FRIEND_HINT
                    : (friendSent() ? "Đã gửi lời mời kết bạn Zalo" : "Gửi lời mời kết bạn Zalo")
                }
                disabled={friendSent() || openingFriend() || sendingFriend() || missingZaloUid()}
                onPress={() => { void handleFriendRequest(); }}
              />
            </If>
            <If when={hasLead()}>
              <Button
                testID="member-profile-view-lead"
                size="sm"
                variant="secondary"
                icon="eye"
                label="Xem khách hàng"
                tooltip="Xem hồ sơ khách hàng"
                onPress={() => {
                  const id = profile()?.leadId;
                  if (typeof id === "number" && id > 0) props.onViewLead?.(id);
                }}
              />
            </If>
            <If when={!hasLead()}>
              <Button
                testID="member-profile-save-lead"
                size="sm"
                variant="secondary"
                icon="user-plus"
                label={savingLead() ? "Đang lưu…" : "Lưu khách hàng"}
                tooltip="Lưu thành viên thành khách hàng CRM"
                disabled={savingLead()}
                onPress={() => { void saveAsLead(); }}
              />
            </If>
            <Button
              testID="member-profile-copy-id"
              size="sm"
              variant="ghost"
              icon={copied() ? "check" : "copy"}
              label={copied() ? "Đã chép" : "Sao chép ID"}
              tooltip="Sao chép UID / SĐT"
              disabled={externalIdText() === "" || copied()}
              onPress={() => { void copyExternalId(); }}
            />
          </View>

          <If when={loading()}>
            <Text testID="member-profile-loading" class="text-xs text-ink-tertiary">
              Đang đồng bộ thông tin thành viên…
            </Text>
          </If>
          <If when={enriching()}>
            <Text testID="member-profile-enriching" class="text-xs text-ink-tertiary">
              Đang bổ sung tên và ảnh từ Zalo…
            </Text>
          </If>

          {/* External ID / phone */}
          <View class="gap-1.5 rounded-[10px] border border-edge bg-card p-3">
            <Text class="text-[11px] font-medium text-ink-secondary">
              {memberExternalIdLabel(profile()?.channel ?? "other")}
            </Text>
            <Text
              testID="member-profile-external-id"
              class="min-w-0 truncate text-[13px] font-medium text-ink tabular-nums"
            >
              {externalIdText() || "Chưa có mã định danh"}
            </Text>
            <If when={phoneText() !== ""}>
              <View class="flex-row items-center justify-between gap-2">
                <Text testID="member-profile-phone" class="min-w-0 flex-1 truncate text-[13px] font-medium text-ink tabular-nums">
                  {phoneText()}
                </Text>
                <IconButton
                  testID="member-profile-copy-phone"
                  icon={copiedPhone() ? "check" : "copy"}
                  label="Sao chép số điện thoại"
                  tooltip="Sao chép SĐT"
                  onPress={() => { void copyPhone(); }}
                />
              </View>
            </If>
          </View>

          {/* Missing Zalo UID guidance */}
          <If when={missingZaloUid()}>
            <View
              testID="member-profile-friend-uid-hint"
              class="rounded-[8px] border border-edge bg-inset px-3 py-2"
            >
              <Text class="text-xs leading-[1.45] text-ink-secondary">{ZALO_MISSING_UID_FRIEND_HINT}</Text>
            </View>
          </If>

          {/* Zalo friend-request greeting & account picker composer */}
          <If when={friendComposerOpen()}>
            <View
              testID="member-profile-friend-composer"
              class="gap-2 rounded-[10px] border border-edge bg-card p-3"
            >
              <Text class="text-xs font-medium text-ink-secondary">
                Gửi lời mời kết bạn Zalo
              </Text>
              <If when={friendAccounts().length > 1}>
                <View class="gap-1 rounded-[8px] bg-inset p-1">
                  <Each of={friendAccounts()} key={(a) => String(a.id)}>
                    {(a) => (
                      <Base
                        testID={`member-profile-friend-account-${a().id}`}
                        selected={selectedFriendAccountId() === a().id}
                        accessibilityLabel={accountLabel(a())}
                        onPress={() => selectedFriendAccountId.set(a().id)}
                        class={`flex-row items-center px-2.5 py-1.5 ${ROW}`}
                      >
                        <Text class="min-w-0 flex-1 truncate text-xs text-ink">
                          {`${accountLabel(a())}${a().connectionStatus === "connected" ? "" : " (chưa kết nối)"}`}
                        </Text>
                      </Base>
                    )}
                  </Each>
                </View>
              </If>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <Input
                    testID="member-profile-friend-input"
                    value={friendMessage()}
                    onValue={(v) => friendMessage.set(v)}
                    placeholder="Nhập lời chào kết bạn…"
                    onSubmit={() => { void submitFriendRequest(); }}
                  />
                </View>
                <Button
                  testID="member-profile-friend-cancel"
                  size="sm"
                  variant="ghost"
                  label="Huỷ"
                  disabled={sendingFriend()}
                  onPress={() => friendComposerOpen.set(false)}
                />
                <Button
                  testID="member-profile-friend-send"
                  size="sm"
                  variant="primary"
                  icon="send"
                  label={sendingFriend() ? "Đang gửi…" : "Gửi"}
                  tooltip="Gửi lời mời kết bạn Zalo"
                  disabled={sendingFriend() || selectedFriendAccountId() === null}
                  onPress={() => { void submitFriendRequest(); }}
                />
              </View>
            </View>
          </If>

          {/* Friend-request guidance (no connected Zalo account, etc.) */}
          <If when={friendHint() !== null && !missingZaloUid()}>
            <View
              testID="member-profile-friend-hint"
              class="rounded-[8px] border border-edge bg-inset px-3 py-2"
            >
              <Text class="text-xs leading-[1.45] text-ink-secondary">{friendHint() ?? ""}</Text>
            </View>
          </If>

          {/* Direct 1-1 first-message composer (Zalo / WhatsApp when no existing DM found) */}
          <If when={directComposerOpen()}>
            <View class="gap-2 rounded-[10px] border border-edge bg-card p-3">
              <Text class="text-xs font-medium text-ink-secondary">
                Bắt đầu trò chuyện 1-1 qua {channelDisplayLabel(profile()?.channel)}
              </Text>
              <If when={directAccounts().length > 1}>
                <View class="gap-1 rounded-[8px] bg-inset p-1">
                  <Each of={directAccounts()} key={(a) => String(a.id)}>
                    {(a) => (
                      <Base
                        testID={`member-profile-direct-account-${a().id}`}
                        selected={selectedAccountId() === a().id}
                        accessibilityLabel={accountLabel(a())}
                        onPress={() => selectedAccountId.set(a().id)}
                        class={`flex-row items-center px-2.5 py-1.5 ${ROW}`}
                      >
                        <Text class="min-w-0 flex-1 truncate text-xs text-ink">
                          {`${accountLabel(a())}${a().connectionStatus === "connected" ? "" : " (chưa kết nối)"}`}
                        </Text>
                      </Base>
                    )}
                  </Each>
                </View>
              </If>
              <View class="flex-row items-center gap-2">
                <View class="min-w-0 flex-1">
                  <Input
                    testID="member-profile-direct-input"
                    value={directMessage()}
                    onValue={(v) => directMessage.set(v)}
                    placeholder="Nhập tin nhắn đầu tiên…"
                    onSubmit={() => { void sendDirectFirstMessage(); }}
                  />
                </View>
                <Button
                  testID="member-profile-direct-send"
                  size="sm"
                  variant="primary"
                  icon="send"
                  label={sendingDirect() ? "Đang gửi…" : "Gửi"}
                  tooltip="Gửi tin nhắn đầu tiên"
                  disabled={sendingDirect() || directMessage().trim() === "" || selectedAccountId() === null}
                  onPress={() => { void sendDirectFirstMessage(); }}
                />
              </View>
            </View>
          </If>

          {/* Direct chat guidance (Messenger / Email / missing UID / no account) */}
          <If when={directHint() !== null}>
            <View
              testID="member-profile-direct-hint"
              class="rounded-[8px] border border-edge bg-inset px-3 py-2"
            >
              <Text class="text-xs leading-[1.45] text-ink-secondary">{directHint() ?? ""}</Text>
            </View>
          </If>

          {/* Error banner */}
          <If when={error() !== null}>
            <Text testID="member-profile-error" class="text-xs text-danger">
              {error() ?? ""}
            </Text>
          </If>
        </View>
      </If>
    </Modal>
  );
}
