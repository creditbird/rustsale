import {
  bodyOf,
  dateSeparatorLabel,
  isRecalledMessage,
  localDateKey,
  type ConversationAttachment,
  type TimelineMessage,
  parseTimestampMs,
} from "./format";
import { formatEmoticons } from "./emoticons";
import { channelLabel, normalizeChannel, type ChannelId } from "./channelRegistry";
import { isWhatsappMediaAttachment, isWhatsappMediaUrl } from "./videoAttachment";
import {
  extractThreadEmailSubject,
  formatReplySubject,
  parseEmailMessageMeta,
  type EmailMessageMeta,
} from "./emailAccounts";

export { extractThreadEmailSubject, formatReplySubject, parseEmailMessageMeta, type EmailMessageMeta };

/** True when a conversation is an `email_thread` or has an Email reply target / Email timeline messages. */
export function isEmailThreadConversation(
  item: Pick<InboxItem, "channels" | "replyTargets"> | null | undefined,
  messages?: readonly TimelineMessage[],
): boolean {
  if (item) {
    if ((item.replyTargets ?? []).some((t) => normalizeChannel(t.channel) === "email" || t.conversationKind === "email_thread")) {
      return true;
    }
    if ((item.channels ?? []).some((b) => normalizeChannel(b.channel) === "email")) {
      return true;
    }
  }
  if (Array.isArray(messages)) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (normalizeChannel(messages[i]?.channel) === "email") return true;
    }
  }
  return false;
}

export interface ChannelBadgeSummary {
  channel: string;
  messageCount: number;
  unreadCount: number;
  channelAccountId?: number | null;
}

export interface InboxReplyTarget {
  conversationId: number;
  channelAccountId: number;
  channel: string;
  accountDisplayName?: string | null;
  conversationKind: string;
  lastInboundAt?: string | null;
  lastMessageAt?: string | null;
  messageCount?: number | null;
  unreadCount?: number | null;
}

export interface ConversationParticipantSummary {
  identityId: number;
  externalId?: string | null;
  displayName?: string | null;
  avatarUrl?: string | null;
  participantRole: string;
}

export interface ConversationMemberAvatar {
  displayName?: string | null;
  avatarUrl?: string | null;
}

export interface InboxItem {
  key: string;
  kind?: "customer" | "unknown" | "group" | "newsletter";
  leadId?: number | null;
  conversationId?: number | null;
  identityId?: number | null;
  title: string;
  avatarUrl?: string | null;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  unreadCount: number;
  channels?: ChannelBadgeSummary[];
  replyTargets: InboxReplyTarget[];
  participantCount?: number;
  participants?: ConversationParticipantSummary[];
  /** Up to a few member avatars for the group collage (`.rul` core contract of #402); falls back to `participants`. */
  memberAvatars?: ConversationMemberAvatar[];
  /** Total group members (`memberAvatars` is only a sample); falls back to `participantCount` then the sample size. */
  memberCount?: number;
  /** RS #426 (Track 2 contract): a pinned conversation sorts first; a muted one raises no desktop notification. */
  isPinned?: boolean;
  pinnedAt?: string | null;
  isMuted?: boolean;
  mutedUntil?: string | null;
}

const sameText = (a: string | null | undefined, b: string | null | undefined): boolean => (a ?? "") === (b ?? "");

/**
 * RS #437: true when the conversation's own profile differs between two inbox pages: title, avatar, kind, lead link,
 * pin/mute state, group size and member collage, and the account names of the reply targets. Channel-agnostic: it
 * reads fields, never a channel name, so Zalo, WhatsApp, Messenger, Email and a future Telegram behave the same.
 * Counts and the channel list are `inboxChannelsChanged`'s business, so a profile enrich never has to touch the composer.
 */
export function inboxProfileChanged(prev: InboxItem, next: InboxItem): boolean {
  if (
    prev.title !== next.title ||
    !sameText(prev.avatarUrl, next.avatarUrl) ||
    (prev.kind ?? null) !== (next.kind ?? null) ||
    (prev.leadId ?? null) !== (next.leadId ?? null) ||
    (prev.isPinned ?? false) !== (next.isPinned ?? false) ||
    !sameText(prev.pinnedAt, next.pinnedAt) ||
    (prev.isMuted ?? false) !== (next.isMuted ?? false) ||
    !sameText(prev.mutedUntil, next.mutedUntil) ||
    (prev.memberCount ?? null) !== (next.memberCount ?? null)
  ) {
    return true;
  }
  const pa = prev.memberAvatars ?? [];
  const na = next.memberAvatars ?? [];
  if (pa.length !== na.length) return true;
  for (let i = 0; i < pa.length; i += 1) {
    if (!sameText(pa[i]?.displayName, na[i]?.displayName) || !sameText(pa[i]?.avatarUrl, na[i]?.avatarUrl)) return true;
  }
  const pt = prev.replyTargets ?? [];
  const nt = next.replyTargets ?? [];
  for (let i = 0; i < Math.min(pt.length, nt.length); i += 1) {
    if (!sameText(pt[i]?.accountDisplayName, nt[i]?.accountDisplayName)) return true;
  }
  return false;
}

/**
 * RS #437: true when what the composer and the channel filter are built on changed: the channel badges (list, per-channel
 * message count) or the reply targets (conversation, account, channel). Only then may the open conversation's active
 * channels and send target be recomputed; a mere profile change must leave draft, reply target and scroll alone.
 */
export function inboxChannelsChanged(prev: InboxItem, next: InboxItem): boolean {
  const pc = prev.channels ?? [];
  const nc = next.channels ?? [];
  if (pc.length !== nc.length) return true;
  for (let i = 0; i < pc.length; i += 1) {
    if (pc[i]?.channel !== nc[i]?.channel || pc[i]?.messageCount !== nc[i]?.messageCount) return true;
  }
  const pt = prev.replyTargets ?? [];
  const nt = next.replyTargets ?? [];
  if (pt.length !== nt.length) return true;
  for (let i = 0; i < pt.length; i += 1) {
    if (
      pt[i]?.conversationId !== nt[i]?.conversationId ||
      pt[i]?.channelAccountId !== nt[i]?.channelAccountId ||
      pt[i]?.channel !== nt[i]?.channel
    ) {
      return true;
    }
  }
  return false;
}

export interface PinnedMessage {
  id: number;
  conversationId: number;
  messageId: number;
  pinnedBy: string | null;
  pinnedAt: string;
  messageText: string | null;
  senderName: string | null;
}

export interface QuickTemplate {
  id: number;
  shortcut: string;
  title: string;
  bodyText: string;
  category: string | null;
  isActive: boolean;
  usageCount: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StagedAttachment {
  stagedAttachmentId: string;
  mediaType: string;
  mimeType: string;
  fileName: string;
  fileSizeBytes: number;
  width?: number | null;
  height?: number | null;
  durationSeconds?: number | null;
  expiresAt: string;
}

export interface ComposerAttachmentItem {
  localId: string;
  stagedAttachmentId: string | null;
  fileName: string;
  mediaType: string;
  mimeType: string;
  sizeBytes: number;
  status: "staging" | "ready" | "removing" | "error";
  thumbnailDataUrl?: string | null;
  errorMessage?: string | null;
}

export interface AttachmentMediaPayload {
  dataUrl: string;
  localPath?: string | null;
  mimeType: string;
  fileName?: string | null;
  sizeBytes?: number;
}

export interface GalleryImageItem {
  key: string;
  attachmentId: number | null;
  messageId: number;
  src: string;
  /** Small preview for the 48x48 filmstrip (RS #414); the lightbox stage keeps using `src`. */
  thumbnailSrc?: string | null;
  /**
   * RS #454: the thumbnail of this image is a `needsLocalThumbnail` one and the <=320px file is not there yet: the
   * filmstrip shows its placeholder instead of falling back to the full-size `src`.
   */
  thumbPending?: boolean;
  /** `src` is still empty or only the thumbnail while a local file can be loaded: the lightbox asks for it (RS #414). */
  needsFullMedia?: boolean;
  localPath?: string | null;
  remoteUrl?: string | null;
  fileName?: string | null;
  caption?: string | null;
  timestamp?: string | null;
}

export interface ZaloStickerRef {
  stickerId: number;
  cateId: number;
  stickerType: number;
  url: string;
  stickerWebpUrl?: string | null;
  stickerUrl?: string | null;
  sticker_url?: string | null;
}

/**
 * Extracts the safest displayable image URL from a Zalo sticker payload (preferring `stickerWebpUrl`,
 * then `stickerUrl`, `sticker_url`, `url`).
 */
export function resolveStickerUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  for (const key of ["stickerWebpUrl", "stickerUrl", "sticker_url", "url"]) {
    const v = obj[key];
    if (typeof v === "string") {
      const safe = safeMediaUrl(v);
      if (safe) return safe;
    }
  }
  return null;
}

export interface GroupCategoryInfo {
  id: number;
  name: string;
}

export interface GroupMemberDetail {
  identity_id: number | null;
  external_id: string | null;
  display_name: string;
  avatar_url: string | null;
  participant_role: string;
  lead_id: number | null;
  lead_name: string | null;
  categories: GroupCategoryInfo[];
}

export interface BatchImportGroupMembersResult {
  imported_count: number;
  updated_count: number;
  skipped_count: number;
  assigned_category_ids: number[];
}

export interface GroupMemberScanResult {
  members: GroupMemberDetail[];
  discovered_count: number;
  profile_hydrated_count: number;
  membership_complete: boolean;
  warning?: string | null;
}

/** Role rank of a group member: the group's owner first, then deputies, then everyone else. */
export function memberRoleRank(role: string | null | undefined): number {
  const r = (role ?? "").trim().toLowerCase();
  if (r === "owner" || r === "creator") return 0;
  if (r === "admin" || r === "deputy") return 1;
  return 2;
}

const memberNameIsReal = (m: GroupMemberDetail): boolean => {
  const n = (m.display_name ?? "").trim();
  return (
    n !== "" &&
    !/^(unknown\b|zalo member|whatsapp member|member)$/i.test(n) &&
    n !== (m.external_id ?? "")
  );
};

function mergeMemberRow(base: GroupMemberDetail, next: GroupMemberDetail): GroupMemberDetail {
  const categories = new Map<number, GroupCategoryInfo>();
  for (const c of [...(base.categories ?? []), ...(next.categories ?? [])]) categories.set(c.id, c);
  return {
    identity_id: next.identity_id ?? base.identity_id,
    external_id: next.external_id ?? base.external_id,
    display_name: memberNameIsReal(next) || !memberNameIsReal(base) ? (next.display_name || base.display_name) : base.display_name,
    avatar_url: next.avatar_url ?? base.avatar_url,
    participant_role: memberRoleRank(next.participant_role) <= memberRoleRank(base.participant_role) ? next.participant_role : base.participant_role,
    lead_id: next.lead_id ?? base.lead_id,
    lead_name: next.lead_id !== null && next.lead_name ? next.lead_name : (base.lead_name ?? next.lead_name),
    categories: [...categories.values()],
  };
}

/** The Trưởng nhóm -> Phó nhóm -> Thành viên -> tên order of every member list. */
export function sortGroupMembers(rows: readonly GroupMemberDetail[]): GroupMemberDetail[] {
  return [...rows].sort(
    (a, b) =>
      memberRoleRank(a.participant_role) - memberRoleRank(b.participant_role) ||
      (a.display_name ?? "").localeCompare(b.display_name ?? "", "vi"),
  );
}

/**
 * RS #443: merges member lists without ever shrinking the result. A member is the same person when `identity_id` or
 * `external_id` matches. Later lists win on fresh data (name, avatar, lead), but a missing value never erases a known
 * one (`lead_id`, `lead_name`, `categories`) and the higher role is kept. The deep scan of a community group can answer
 * with 2 of its 13 members: that answer adds to the list, it does not replace it.
 */
export function mergeGroupMembers(...lists: ReadonlyArray<readonly GroupMemberDetail[] | null | undefined>): GroupMemberDetail[] {
  const byIdentity = new Map<number, number>();
  const byExternal = new Map<string, number>();
  const out: GroupMemberDetail[] = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (raw === null || typeof raw !== "object") continue;
      const m: GroupMemberDetail = { ...raw, categories: Array.isArray(raw.categories) ? raw.categories : [] };
      const idx =
        (m.identity_id !== null && m.identity_id !== undefined ? byIdentity.get(m.identity_id) : undefined) ??
        (m.external_id ? byExternal.get(m.external_id) : undefined);
      if (idx === undefined) {
        out.push(m);
        if (m.identity_id !== null && m.identity_id !== undefined) byIdentity.set(m.identity_id, out.length - 1);
        if (m.external_id) byExternal.set(m.external_id, out.length - 1);
      } else {
        const merged = mergeMemberRow(out[idx]!, m);
        out[idx] = merged;
        if (merged.identity_id !== null && merged.identity_id !== undefined) byIdentity.set(merged.identity_id, idx);
        if (merged.external_id) byExternal.set(merged.external_id, idx);
      }
    }
  }
  return sortGroupMembers(out);
}

export interface ForwardTargetOption {
  conversationId: number;
  title: string;
  channel: string;
  accountDisplayName?: string | null;
  kind: string;
}

// ---- Channel helpers (RS #124) ----

export type NormalizedChannel = ChannelId;

/** Channel key via the registry (`fb`/`facebook` -> messenger, `wa` -> whatsapp, `tg` -> telegram, `mail` -> email). */
export function normalizeChannelKey(raw: string | null | undefined): NormalizedChannel {
  return normalizeChannel(raw);
}

export function channelDisplayLabel(raw: string | null | undefined): string {
  return channelLabel(raw);
}

/** Resolves unique channel keys for an inbox item (preferring `channels`, falling back to `replyTargets`). */
export function resolveItemChannels(item: Pick<InboxItem, "channels" | "replyTargets">): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const b of item.channels ?? []) {
    const key = normalizeChannelKey(b.channel);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(b.channel);
    }
  }
  if (out.length === 0) {
    for (const t of item.replyTargets ?? []) {
      const key = normalizeChannelKey(t.channel);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(t.channel);
      }
    }
  }
  return out;
}

/**
 * RS #488 N5: the channel of a row's corner icon. A conversation on several channels shows the channel of its LAST
 * message (the reply target with the newest `lastMessageAt`); without timestamps it is the first channel.
 */
export function lastMessageChannel(item: Pick<InboxItem, "channels" | "replyTargets">): string | null {
  let best: { channel: string; at: number } | null = null;
  for (const t of item.replyTargets ?? []) {
    const at = t.lastMessageAt === undefined || t.lastMessageAt === null ? Number.NaN : parseTimestampMs(t.lastMessageAt);
    if (Number.isNaN(at)) continue;
    if (best === null || at > best.at) best = { channel: t.channel, at };
  }
  return best?.channel ?? resolveItemChannels(item)[0] ?? null;
}

export function isGroupConversation(item: InboxItem | null): boolean {
  if (!item) return false;
  if (item.kind === "group" || item.kind === "newsletter") return true; // RS #522: a channel is a one-to-many chat like a group
  return item.replyTargets.some((t) => t.conversationKind === "group");
}

// ---- Interactive channel view filter helpers (RS #129) ----

export interface ChannelFilterOption {
  /** Stable selection key: normalized channel (`zalo`) for single-target platforms, or `conv:<id>` when a platform has multiple distinct accounts on this Lead. */
  key?: string;
  channel: string;
  normalized: NormalizedChannel;
  label: string;
  messageCount: number;
  unreadCount: number;
  conversationId?: number | null;
  /** RS #580: all conversationIds belonging to this `(channel, channelAccountId)` group (e.g. multiple `email_thread`s on one account). */
  conversationIds?: number[];
  channelAccountId?: number | null;
  colorTag?: string | null;
}

/** Minimal account metadata needed to render multi-account pills, header toggles and Sticky-Reply Guard warnings. */
export interface AccountMetaBrief {
  id: number;
  channel: string;
  label?: string | null;
  displayName?: string | null;
  colorTag?: string | null;
}

/** Short nickname for an `InboxReplyTarget`, preferring account store `label` -> `accountDisplayName` -> store `displayName`. */
export function resolveTargetNickname(
  target: Pick<InboxReplyTarget, "channelAccountId" | "accountDisplayName">,
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): string {
  const meta = accounts?.get(target.channelAccountId);
  const lbl = (meta?.label ?? "").trim();
  if (lbl !== "") return lbl;
  const dn = (target.accountDisplayName ?? "").trim();
  if (dn !== "") return dn;
  const metaDn = (meta?.displayName ?? "").trim();
  if (metaDn !== "") return metaDn;
  return `Tài khoản #${target.channelAccountId}`;
}

/** Formats `<Channel> · <Nickname>` for a reply target. */
export function formatTargetAccountLabel(
  target: Pick<InboxReplyTarget, "channel" | "channelAccountId" | "accountDisplayName">,
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): string {
  return `${channelDisplayLabel(target.channel)} · ${resolveTargetNickname(target, accounts)}`;
}

interface ReplyTargetAccountGroup {
  groupKey: string;
  normalized: NormalizedChannel;
  channelAccountId: number;
  rep: InboxReplyTarget;
  conversationIds: number[];
  messageCount: number;
  unreadCount: number;
}

function targetRecencyMs(t: InboxReplyTarget): number {
  const inboundMs = t.lastInboundAt ? parseTimestampMs(t.lastInboundAt) : Number.NaN;
  if (!Number.isNaN(inboundMs)) return inboundMs;
  const lastMs = t.lastMessageAt ? parseTimestampMs(t.lastMessageAt) : Number.NaN;
  return Number.isNaN(lastMs) ? Number.NEGATIVE_INFINITY : lastMs;
}

/**
 * RS #580: Deduplicates `replyTargets` by `(normalizedChannel, channelAccountId)` for the Composer pill/select bar.
 * Multiple `email_thread` conversations belonging to the same `(email, channelAccountId)` collapse into ONE pill:
 * keeps the currently selected target if it belongs to that group, otherwise the newest target in the group.
 */
export function dedupeComposerReplyTargets(
  replyTargets: readonly InboxReplyTarget[],
  selectedTargetId: number | null,
): InboxReplyTarget[] {
  if (replyTargets.length <= 1) return [...replyTargets];
  const groups = new Map<string, InboxReplyTarget[]>();
  const order: string[] = [];
  for (const t of replyTargets) {
    const key = `${normalizeChannelKey(t.channel)}:${t.channelAccountId}`;
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
      order.push(key);
    }
    list.push(t);
  }
  const out: InboxReplyTarget[] = [];
  for (const key of order) {
    const list = groups.get(key)!;
    if (list.length === 1) {
      out.push(list[0]!);
      continue;
    }
    const chosen =
      selectedTargetId !== null ? list.find((t) => t.conversationId === selectedTargetId) : undefined;
    if (chosen) {
      out.push(chosen);
      continue;
    }
    let best = list[0]!;
    let bestMs = targetRecencyMs(best);
    for (let i = 1; i < list.length; i += 1) {
      const cand = list[i]!;
      const ms = targetRecencyMs(cand);
      if (ms > bestMs) {
        best = cand;
        bestMs = ms;
      }
    }
    out.push(best);
  }
  return out;
}

function groupReplyTargetsByAccount(targets: readonly InboxReplyTarget[]): ReplyTargetAccountGroup[] {
  const byKey = new Map<string, ReplyTargetAccountGroup>();
  const order: string[] = [];
  for (const t of targets) {
    const normalized = normalizeChannelKey(t.channel);
    const groupKey = `${normalized}:${t.channelAccountId}`;
    const existing = byKey.get(groupKey);
    const msgCount = typeof t.messageCount === "number" && t.messageCount >= 0 ? t.messageCount : 0;
    const unread = typeof t.unreadCount === "number" && t.unreadCount >= 0 ? t.unreadCount : 0;
    if (existing) {
      if (!existing.conversationIds.includes(t.conversationId)) {
        existing.conversationIds.push(t.conversationId);
      }
      existing.messageCount += msgCount;
      existing.unreadCount += unread;
    } else {
      const grp: ReplyTargetAccountGroup = {
        groupKey,
        normalized,
        channelAccountId: t.channelAccountId,
        rep: t,
        conversationIds: [t.conversationId],
        messageCount: msgCount,
        unreadCount: unread,
      };
      byKey.set(groupKey, grp);
      order.push(groupKey);
    }
  }
  return order.map((k) => byKey.get(k)!);
}

/**
 * RS #570 + #580: Resolves header view-filter options for a merged Lead conversation.
 * - Groups all `replyTargets` sharing `(normalizedChannel, channelAccountId)` into ONE option
 *   (summing `messageCount`/`unreadCount` and preserving `conversationIds: number[]`), so multiple
 *   `email_thread`s on one Email account NEVER create duplicate `Email · Tymon Gmail` pills.
 * - Progressive Disclosure: when each channel has at most 1 distinct account, keys stay normalized channel
 *   names (`zalo`, `whatsapp`, `messenger`, `email`).
 * - When a channel has >= 2 distinct accounts on the same Lead (e.g. 2 Zalo or 2 Email accounts), expands
 *   into per-account toggle pills (`Zalo · Cá nhân`, `Zalo · Sales 01`) keyed by `conv:<representativeId>`.
 */
export function resolveTargetFilterOptions(
  item: Pick<InboxItem, "channels" | "replyTargets">,
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): ChannelFilterOption[] {
  const targets = item.replyTargets ?? [];
  const accountGroups = groupReplyTargetsByAccount(targets);
  const distinctAccountsPerChannel = new Map<NormalizedChannel, number>();
  for (const g of accountGroups) {
    distinctAccountsPerChannel.set(g.normalized, (distinctAccountsPerChannel.get(g.normalized) ?? 0) + 1);
  }
  const hasSameChannelMultiAccount = [...distinctAccountsPerChannel.values()].some((n) => n >= 2);
  if (!hasSameChannelMultiAccount) {
    return resolveChannelFilterOptions(item).map((o) => {
      const group = accountGroups.find((g) => g.normalized === o.normalized);
      const meta = group ? accounts?.get(group.channelAccountId) : undefined;
      return {
        ...o,
        key: o.normalized,
        conversationId: group?.rep.conversationId ?? null,
        conversationIds: group ? [...group.conversationIds] : [],
        channelAccountId: group?.channelAccountId ?? null,
        colorTag: meta?.colorTag ?? null,
      };
    });
  }

  const baseByChannel = new Map<NormalizedChannel, ChannelFilterOption>();
  for (const opt of resolveChannelFilterOptions(item)) baseByChannel.set(opt.normalized, opt);
  const out: ChannelFilterOption[] = [];
  const handledChannels = new Set<NormalizedChannel>();

  for (const g of accountGroups) {
    const norm = g.normalized;
    const sameChannelAccounts = distinctAccountsPerChannel.get(norm) ?? 1;
    const meta = accounts?.get(g.channelAccountId);
    if (sameChannelAccounts >= 2) {
      handledChannels.add(norm);
      out.push({
        key: `conv:${g.rep.conversationId}`,
        channel: g.rep.channel,
        normalized: norm,
        label: formatTargetAccountLabel(g.rep, accounts),
        messageCount: g.messageCount,
        unreadCount: g.unreadCount,
        conversationId: g.rep.conversationId,
        conversationIds: [...g.conversationIds],
        channelAccountId: g.channelAccountId,
        colorTag: meta?.colorTag ?? null,
      });
    } else if (!handledChannels.has(norm)) {
      handledChannels.add(norm);
      const base = baseByChannel.get(norm);
      out.push({
        key: norm,
        channel: g.rep.channel,
        normalized: norm,
        label: base?.label ?? channelDisplayLabel(g.rep.channel),
        messageCount: base?.messageCount ?? g.messageCount,
        unreadCount: base?.unreadCount ?? g.unreadCount,
        conversationId: g.rep.conversationId,
        conversationIds: [...g.conversationIds],
        channelAccountId: g.channelAccountId,
        colorTag: meta?.colorTag ?? null,
      });
    }
  }
  for (const opt of baseByChannel.values()) {
    if (!handledChannels.has(opt.normalized)) {
      out.push({ ...opt, key: opt.normalized, conversationIds: [] });
    }
  }
  return out;
}

/** True when a non-group conversation spans >= 2 distinct `(channel, accountId)` filter options. */
export function canFilterConversationTargets(
  item: InboxItem | null,
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): boolean {
  if (!item || isGroupConversation(item)) return false;
  return resolveTargetFilterOptions(item, accounts).length >= 2;
}

/** Checks whether an active key list includes a given filter option key (`conv:N` or normalized channel). */
export function isFilterKeyEnabled(key: string, activeKeys: readonly string[]): boolean {
  if (activeKeys.length === 0) return true;
  if (key.startsWith("conv:")) return activeKeys.includes(key);
  const norm = normalizeChannelKey(key);
  return activeKeys.some((k) => !k.startsWith("conv:") && normalizeChannelKey(k) === norm);
}

/** Reconciles persisted active filter keys against currently available option keys. */
export function reconcileActiveFilterKeys(
  availableKeys: readonly string[],
  stored: readonly string[] | null | undefined,
): string[] {
  if (availableKeys.length === 0) return [];
  if (!stored || stored.length === 0) return [...availableKeys];
  const kept = availableKeys.filter((k) => isFilterKeyEnabled(k, stored));
  return kept.length > 0 ? kept : [...availableKeys];
}

export function isAllFilterKeysActive(availableKeys: readonly string[], activeKeys: readonly string[]): boolean {
  if (availableKeys.length === 0) return true;
  return availableKeys.every((k) => isFilterKeyEnabled(k, activeKeys));
}

export function toggleActiveFilterKey(
  availableKeys: readonly string[],
  currentActive: readonly string[],
  keyToToggle: string,
): string[] {
  const current = reconcileActiveFilterKeys(availableKeys, currentActive);
  if (availableKeys.length === 0) return [];
  const enabled = isFilterKeyEnabled(keyToToggle, current);
  if (enabled) {
    if (current.length <= 1) return current;
    return current.filter((k) =>
      keyToToggle.startsWith("conv:") ? k !== keyToToggle : normalizeChannelKey(k) !== normalizeChannelKey(keyToToggle),
    );
  }
  return availableKeys.filter((k) => isFilterKeyEnabled(k, current) || k === keyToToggle || (!keyToToggle.startsWith("conv:") && !k.startsWith("conv:") && normalizeChannelKey(k) === normalizeChannelKey(keyToToggle)));
}

/** Filters messages against active target keys (`conv:<id>` matches `conversationId`; channel keys match normalized channel). */
export function filterMessagesByTargetKeys(
  messages: readonly TimelineMessage[],
  item: Pick<InboxItem, "channels" | "replyTargets">,
  activeKeys: readonly string[],
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): TimelineMessage[] {
  const opts = resolveTargetFilterOptions(item, accounts);
  const availableKeys = opts.map((o) => o.key ?? o.normalized);
  if (availableKeys.length < 2 || isAllFilterKeysActive(availableKeys, activeKeys)) {
    return [...messages];
  }
  const hasConvKeys = availableKeys.some((k) => k.startsWith("conv:"));
  if (!hasConvKeys) {
    return filterMessagesByChannels(messages, item, activeKeys);
  }
  const allowedConvIds = new Set<number>();
  const allowedAccountKeys = new Set<string>();
  const allowedChannels = new Set<NormalizedChannel>();
  for (const o of opts) {
    const k = o.key ?? o.normalized;
    if (!isFilterKeyEnabled(k, activeKeys)) continue;
    if (k.startsWith("conv:")) {
      if (typeof o.conversationId === "number") allowedConvIds.add(o.conversationId);
      for (const cid of o.conversationIds ?? []) allowedConvIds.add(cid);
      if (typeof o.channelAccountId === "number") {
        allowedAccountKeys.add(`${o.normalized}:${o.channelAccountId}`);
      }
    } else {
      allowedChannels.add(o.normalized);
    }
  }
  return messages.filter((m) => {
    if (typeof m.conversationId === "number" && allowedConvIds.has(m.conversationId)) return true;
    const ch = resolveMessageChannel(m, item);
    if (ch !== null && typeof m.channelAccountId === "number" && allowedAccountKeys.has(`${ch}:${m.channelAccountId}`)) {
      return true;
    }
    if (ch !== null && allowedChannels.has(ch)) return true;
    return false;
  });
}

/** Unique raw channels needed for `contactTimeline` given the active filter keys. */
export function activeChannelsForFilterKeys(
  options: readonly ChannelFilterOption[],
  activeKeys: readonly string[],
): string[] {
  const seen = new Set<NormalizedChannel>();
  const out: string[] = [];
  for (const o of options) {
    const k = o.key ?? o.normalized;
    if (!isFilterKeyEnabled(k, activeKeys)) continue;
    if (!seen.has(o.normalized)) {
      seen.add(o.normalized);
      out.push(o.channel);
    }
  }
  return out;
}

/**
 * RS #570 Sticky-Reply Guard: returns the reply target that received the most recent inbound message
 * from the customer (`lastInboundAt` newest). Falls back to `replyTargets[0]` when none has a timestamp.
 */
export function resolveLatestInboundTarget(
  replyTargets: readonly InboxReplyTarget[],
): InboxReplyTarget | null {
  if (replyTargets.length === 0) return null;
  let best: { target: InboxReplyTarget; at: number } | null = null;
  for (const t of replyTargets) {
    if (!t.lastInboundAt) continue;
    const ms = parseTimestampMs(t.lastInboundAt);
    if (Number.isNaN(ms)) continue;
    if (best === null || ms > best.at) best = { target: t, at: ms };
  }
  return best?.target ?? null;
}

/**
 * Picks the composer's default reply target honoring Sticky-Reply Guard + active header filter keys:
 * 1) Keeps `selectedTargetId` if it is still enabled.
 * 2) Otherwise prefers the enabled target with the newest `lastInboundAt` (Sticky-Reply Guard).
 * 3) Otherwise falls back to the first enabled target / `replyTargets[0]`.
 */
export function resolveComposerTargetForActiveKeys(
  replyTargets: readonly InboxReplyTarget[],
  selectedTargetId: number | null,
  activeKeys: readonly string[],
): InboxReplyTarget | null {
  if (replyTargets.length === 0) return null;
  const activeAccountGroups = new Set<string>();
  for (const t of replyTargets) {
    if (activeKeys.includes(`conv:${t.conversationId}`)) {
      activeAccountGroups.add(`${normalizeChannelKey(t.channel)}:${t.channelAccountId}`);
    }
  }
  const targetEnabled = (t: InboxReplyTarget): boolean => {
    if (activeKeys.length === 0) return true;
    if (activeKeys.includes(`conv:${t.conversationId}`)) return true;
    const norm = normalizeChannelKey(t.channel);
    if (activeAccountGroups.has(`${norm}:${t.channelAccountId}`)) return true;
    return activeKeys.some((k) => !k.startsWith("conv:") && normalizeChannelKey(k) === norm);
  };
  if (selectedTargetId !== null) {
    const chosen = replyTargets.find((t) => t.conversationId === selectedTargetId);
    if (chosen && targetEnabled(chosen)) return chosen;
  }
  const enabledTargets = replyTargets.filter(targetEnabled);
  const pool = enabledTargets.length > 0 ? enabledTargets : replyTargets;
  return resolveLatestInboundTarget(pool) ?? pool[0] ?? null;
}

export interface StickyReplyGuardState {
  mismatch: boolean;
  inboundTarget: InboxReplyTarget | null;
  selectedTarget: InboxReplyTarget | null;
  inboundLabel: string;
  selectedLabel: string;
  warningText: string | null;
}

/**
 * RS #570 Sticky-Reply Guard (RFC §4.3): detects when the user manually switched the Composer target away
 * from the account that most recently received an inbound message from the customer.
 */
export function evaluateStickyReplyMismatch(
  replyTargets: readonly InboxReplyTarget[],
  selectedTargetId: number | null,
  accounts?: ReadonlyMap<number, AccountMetaBrief>,
): StickyReplyGuardState {
  const none: StickyReplyGuardState = {
    mismatch: false,
    inboundTarget: null,
    selectedTarget: null,
    inboundLabel: "",
    selectedLabel: "",
    warningText: null,
  };
  if (replyTargets.length < 2 || selectedTargetId === null) return none;
  const inbound = resolveLatestInboundTarget(replyTargets);
  const selected = replyTargets.find((t) => t.conversationId === selectedTargetId) ?? null;
  if (!inbound || !selected) return none;
  if (
    (inbound.conversationId === selected.conversationId && inbound.channelAccountId === selected.channelAccountId) ||
    (normalizeChannelKey(inbound.channel) === normalizeChannelKey(selected.channel) &&
      inbound.channelAccountId === selected.channelAccountId)
  ) {
    return none;
  }
  const inboundLabel = formatTargetAccountLabel(inbound, accounts);
  const selectedLabel = formatTargetAccountLabel(selected, accounts);
  return {
    mismatch: true,
    inboundTarget: inbound,
    selectedTarget: selected,
    inboundLabel,
    selectedLabel,
    warningText: `Khách vừa nhắn vào ${inboundLabel} — bạn đang gửi từ ${selectedLabel}`,
  };
}

/**
 * RS #570 Progressive Disclosure for Inbox `<List>` rows:
 * Returns `{ accountId, nickname, colorTag }` ONLY when the row's primary/last-message platform has >= 2 enabled accounts.
 * Returns `null` when the platform has <= 1 account (keeping 1-account inbox rows clean and unchanged).
 */
export function resolveInboxRowAccountPill(
  item: Pick<InboxItem, "channels" | "replyTargets">,
  accounts: ReadonlyMap<number, AccountMetaBrief>,
  channelCounts: Readonly<Record<string, number>>,
): { accountId: number; nickname: string; colorTag: string } | null {
  const targets = item.replyTargets ?? [];
  if (targets.length === 0) return null;
  // Pick the reply target of the newest message (same tie-break as `lastMessageChannel`).
  let chosen = targets[0]!;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const t of targets) {
    const ms = t.lastMessageAt ? parseTimestampMs(t.lastMessageAt) : Number.NaN;
    if (!Number.isNaN(ms) && ms > bestAt) {
      bestAt = ms;
      chosen = t;
    }
  }
  const ch = normalizeChannelKey(chosen.channel);
  if ((channelCounts[ch] ?? 0) < 2) return null;
  const meta = accounts.get(chosen.channelAccountId);
  return {
    accountId: chosen.channelAccountId,
    nickname: resolveTargetNickname(chosen, accounts),
    colorTag: meta?.colorTag ?? "slate",
  };
}

/**
 * Resolves unique channel options with message/unread counts for an inbox item.
 * Prefers `channels` metadata and also appends any unseen channels present in `replyTargets`.
 */
export function resolveChannelFilterOptions(
  item: Pick<InboxItem, "channels" | "replyTargets">,
): ChannelFilterOption[] {
  const byKey = new Map<NormalizedChannel, ChannelFilterOption>();
  const order: NormalizedChannel[] = [];
  for (const b of item.channels ?? []) {
    const normalized = normalizeChannelKey(b.channel);
    const existing = byKey.get(normalized);
    if (existing) {
      existing.messageCount += Math.max(0, b.messageCount ?? 0);
      existing.unreadCount += Math.max(0, b.unreadCount ?? 0);
    } else {
      const opt: ChannelFilterOption = {
        channel: b.channel,
        normalized,
        label: channelDisplayLabel(b.channel),
        messageCount: Math.max(0, b.messageCount ?? 0),
        unreadCount: Math.max(0, b.unreadCount ?? 0),
      };
      byKey.set(normalized, opt);
      order.push(normalized);
    }
  }
  for (const t of item.replyTargets ?? []) {
    const normalized = normalizeChannelKey(t.channel);
    if (!byKey.has(normalized)) {
      byKey.set(normalized, {
        channel: t.channel,
        normalized,
        label: channelDisplayLabel(t.channel),
        messageCount: 0,
        unreadCount: 0,
      });
      order.push(normalized);
    }
  }
  return order.map((k) => byKey.get(k)!);
}

/** Multi-select channel filter applies to non-group conversations spanning at least 2 channels. */
export function canFilterConversationChannels(item: InboxItem | null): boolean {
  if (!item || isGroupConversation(item)) return false;
  return resolveChannelFilterOptions(item).length >= 2;
}

export function isChannelEnabled(channel: string | null | undefined, active: readonly string[]): boolean {
  if (!channel || active.length === 0) return true;
  const target = normalizeChannelKey(channel);
  return active.some((ch) => normalizeChannelKey(ch) === target);
}

export function isAllChannelsActive(available: readonly string[], active: readonly string[]): boolean {
  if (available.length === 0) return true;
  const activeSet = new Set(active.map((ch) => normalizeChannelKey(ch)));
  return available.every((ch) => activeSet.has(normalizeChannelKey(ch)));
}

/**
 * Reconciles persisted active channels against the conversation's currently available channels.
 * Defaults to all available channels when unset or when none of the stored channels remain.
 */
export function reconcileActiveChannels(
  available: readonly string[],
  stored: readonly string[] | null | undefined,
): string[] {
  if (available.length === 0) return [];
  if (!stored || stored.length === 0) return [...available];
  const storedSet = new Set(stored.map((ch) => normalizeChannelKey(ch)));
  const kept = available.filter((ch) => storedSet.has(normalizeChannelKey(ch)));
  return kept.length > 0 ? kept : [...available];
}

/**
 * Toggles a channel on/off while preserving `available` order and guarding against an empty selection
 * (at least 1 channel always remains enabled).
 */
export function toggleActiveChannel(
  available: readonly string[],
  currentActive: readonly string[],
  channelToToggle: string,
): string[] {
  const current = reconcileActiveChannels(available, currentActive);
  if (available.length === 0) return [];
  const targetKey = normalizeChannelKey(channelToToggle);
  const activeKeys = new Set(current.map((ch) => normalizeChannelKey(ch)));
  if (activeKeys.has(targetKey)) {
    if (current.length <= 1) return current;
    return current.filter((ch) => normalizeChannelKey(ch) !== targetKey);
  }
  return available.filter(
    (ch) => activeKeys.has(normalizeChannelKey(ch)) || normalizeChannelKey(ch) === targetKey,
  );
}

export function formatChatCaption(
  loadedCount: number,
  available: readonly string[],
  active: readonly string[],
): string {
  const base = `${loadedCount} tin đã tải`;
  if (available.length < 2) return base;
  const reconciled = reconcileActiveChannels(available, active);
  if (isAllChannelsActive(available, reconciled)) return base;
  const labels = reconciled.map((ch) => channelDisplayLabel(ch));
  return `${base} · Đang xem: ${labels.join(", ")}`;
}

/**
 * RS #494: the one-line sub-title of the 56px chat header, replacing the old "N tin đã tải" caption: the phone number
 * of a person (unless the title already is the number), "Nhóm" for a group, else the channel names. When a multi-channel
 * conversation is narrowed to some of its channels the narrowing is appended ("Đang xem: …").
 */
export function chatSubline(
  item: InboxItem,
  available: readonly string[],
  active: readonly string[],
  optionLabels?: ReadonlyMap<string, string>,
): string {
  let base: string;
  if (isGroupConversation(item)) {
    base = item.kind === "newsletter" ? "Kênh" : "Nhóm";
  } else {
    const phone = resolveInitialPhone(item);
    const title = item.title.trim();
    base =
      phone !== "" && phone !== title
        ? phone
        : [...new Set(available.map((ch) => (ch.startsWith("conv:") ? (optionLabels?.get(ch) ?? ch) : channelDisplayLabel(ch))))].join(" · ");
  }
  if (available.length >= 2) {
    const reconciled = reconcileActiveFilterKeys(available, active);
    if (!isAllFilterKeysActive(available, reconciled)) {
      const labels = reconciled.map((ch) => optionLabels?.get(ch) ?? channelDisplayLabel(ch));
      return `${base} · Đang xem: ${labels.join(", ")}`;
    }
  }
  return base;
}

export function resolveMessageChannel(
  msg: Pick<TimelineMessage, "channel" | "conversationId">,
  item: Pick<InboxItem, "channels" | "replyTargets"> | null,
  fallbackConversationId?: number | null,
): NormalizedChannel | null {
  if (msg.channel && msg.channel.trim() !== "") {
    return normalizeChannelKey(msg.channel);
  }
  const convId = typeof msg.conversationId === "number" ? msg.conversationId : (fallbackConversationId ?? null);
  if (convId !== null && item) {
    const target = item.replyTargets.find((t) => t.conversationId === convId);
    if (target && target.channel.trim() !== "") {
      return normalizeChannelKey(target.channel);
    }
  }
  return null;
}

export function filterMessagesByChannels(
  messages: readonly TimelineMessage[],
  item: Pick<InboxItem, "channels" | "replyTargets">,
  active: readonly string[],
): TimelineMessage[] {
  const available = resolveChannelFilterOptions(item).map((o) => o.channel);
  if (available.length < 2 || isAllChannelsActive(available, active)) {
    return [...messages];
  }
  return messages.filter((m) => {
    const ch = resolveMessageChannel(m, item);
    return ch === null || isChannelEnabled(ch, active);
  });
}

/**
 * Picks the composer outbound target aligned with currently enabled view channels.
 * Keeps `selectedTargetId` when its channel is still enabled; otherwise falls back
 * to the first replyTarget whose channel is active.
 */
export function resolveComposerTargetForActiveChannels(
  replyTargets: readonly InboxReplyTarget[],
  selectedTargetId: number | null,
  active: readonly string[],
): InboxReplyTarget | null {
  if (replyTargets.length === 0) return null;
  if (selectedTargetId !== null) {
    const chosen = replyTargets.find((t) => t.conversationId === selectedTargetId);
    if (chosen && (active.length === 0 || isChannelEnabled(chosen.channel, active))) {
      return chosen;
    }
  }
  if (active.length > 0) {
    const firstEnabled = replyTargets.find((t) => isChannelEnabled(t.channel, active));
    if (firstEnabled) return firstEnabled;
  }
  return replyTargets[0] ?? null;
}

export function channelFilterTooltip(
  kind: "all" | "channel",
  opts: { label?: string; active: boolean; isAllActive: boolean; isLastActive?: boolean },
): string {
  if (kind === "all") {
    return opts.isAllActive
      ? "Đang hiển thị tất cả kênh"
      : "Hiển thị tin nhắn từ tất cả kênh";
  }
  const name = opts.label ?? "Kênh";
  if (opts.active && opts.isLastActive) {
    return `Đang chỉ xem ${name} (giữ tối thiểu 1 kênh)`;
  }
  if (opts.active) {
    return `Đang hiển thị ${name} — bấm để ẩn kênh này`;
  }
  return `Đang ẩn ${name} — bấm để hiển thị thêm`;
}

// ---- Media & sticker helpers (RS #124 / #543) ----

const ZALO_HTTP_MEDIA_RE = /^http:\/\/((?:[a-z0-9-]+\.)+(?:zdn|zadn)\.vn)(?=[/?#]|$)/i;

/**
 * RS #543: safely upgrades Zalo CDN/avatar URLs (`http://*.zdn.vn` and `http://*.zadn.vn`) to `https://`
 * so `app/nsh.json` HTTPS-only network allowlist does not block Zalo avatars or ecard assets.
 */
export function upgradeZaloMediaUrl(url: string): string {
  return ZALO_HTTP_MEDIA_RE.test(url) ? `https://${url.slice(7)}` : url;
}

export function safeMediaUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (trimmed === "") return null;
  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("data:image/")
  ) {
    return upgradeZaloMediaUrl(trimmed);
  }
  return null;
}

/**
 * RS #454: true when the attachment's own `thumbnailUrl` is NOT a small preview, so a bubble/collage/drawer/filmstrip
 * cell must not decode it: the URL is empty or equal to `remoteUrl` (99.7% of Zalo images, large WhatsApp/Facebook/
 * Email ones), or only a (large) original `localPath` exists. Such a cell asks the worker for a <=320px thumbnail
 * (`ConversationNetwork.attachmentThumbnail`) and shows a placeholder meanwhile. A distinct small `thumbnailUrl` stays as is.
 * Needs a saved attachment (`id > 0`): the worker finds the original by id.
 */
export function needsLocalThumbnail(
  att: Pick<ConversationAttachment, "id" | "thumbnailUrl" | "remoteUrl" | "localPath">,
  channel?: string | null,
): boolean {
  if (typeof att.id !== "number" || !Number.isSafeInteger(att.id) || att.id <= 0) return false;
  const thumb = safeMediaUrl(att.thumbnailUrl);
  const remote = safeMediaUrl(att.remoteUrl);
  const local = typeof att.localPath === "string" && att.localPath.trim() !== "";
  // RS #554: un-decrypted WhatsApp media (`*.whatsapp.net`) is E2E ciphertext and must never be sent to rsale-media-worker.
  if (!local && (isWhatsappMediaUrl(remote) || isWhatsappMediaUrl(thumb) || isWhatsappMediaAttachment(att, channel))) {
    return false;
  }
  if (thumb === null) return remote !== null || local;
  return thumb === remote;
}

/** RS #454: the thumbnail state a gallery/drawer collector reads (`file://` URLs by attachment id + the ids that failed). */
export interface ThumbnailState {
  resolved: Record<number, { dataUrl: string }>;
  failed: ReadonlySet<number>;
}

export function isImageAttachment(att: Pick<ConversationAttachment, "mediaType" | "mimeType">): boolean {
  const mt = (att.mediaType ?? "").trim().toLowerCase();
  const mime = (att.mimeType ?? "").trim().toLowerCase();
  return mt === "image" || mt === "photo" || mime.startsWith("image/");
}

/** #446: the core stores a pasted/shared link as a `text` or `link` attachment row; it is never a file card. */
export function isTextOrLinkAttachment(
  att: Pick<ConversationAttachment, "mediaType"> & { attachmentType?: string | null; attachment_type?: string | null },
): boolean {
  // The core names the kind `mediaType` (camelCase answer) or `attachment_type` (the column); any of them saying text/link counts.
  return [att.attachmentType, att.attachment_type, att.mediaType].some((v) => {
    const t = (v ?? "").trim().toLowerCase();
    return t === "text" || t === "link";
  });
}

/**
 * #446: a "ghost" file attachment that only echoes the link card of the same message (no local copy, no size, and its
 * remote URL is the card's URL).
 */
export function isLinkShadowAttachment(
  att: Pick<ConversationAttachment, "localPath" | "sizeBytes" | "remoteUrl">,
  card: { url: string } | null,
): boolean {
  if (card === null) return false;
  if (att.localPath) return false;
  if (typeof att.sizeBytes === "number" && att.sizeBytes > 0) return false;
  const remote = (att.remoteUrl ?? "").trim();
  return remote !== "" && remote === card.url;
}

export function isStickerAttachment(att: Pick<ConversationAttachment, "mediaType">): boolean {
  return (att.mediaType ?? "").trim().toLowerCase() === "sticker";
}

/** RS #543: true when a sticker attachment is a Telegram WebM video sticker (`video/webm` or `.webm`). */
export function isWebmStickerAttachment(
  att: Pick<ConversationAttachment, "mimeType" | "fileName" | "localPath" | "remoteUrl"> | null | undefined,
): boolean {
  if (!att) return false;
  const mime = (att.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "video/webm") return true;
  for (const candidate of [att.fileName, att.localPath, att.remoteUrl]) {
    if (typeof candidate === "string" && /\.webm(?:[?#]|$)/i.test(candidate.trim())) return true;
  }
  return false;
}

/** RS #543: true when a sticker attachment is a Telegram animated Lottie `.tgs` sticker (`application/x-tgsticker` or `.tgs`). */
export function isTgsStickerAttachment(
  att: Pick<ConversationAttachment, "mimeType" | "fileName" | "localPath" | "remoteUrl"> | null | undefined,
): boolean {
  if (!att) return false;
  const mime = (att.mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mime === "application/x-tgsticker") return true;
  for (const candidate of [att.fileName, att.localPath, att.remoteUrl]) {
    if (typeof candidate === "string" && /\.tgs(?:[?#]|$)/i.test(candidate.trim())) return true;
  }
  return false;
}

export function isStickerMessage(m: Pick<TimelineMessage, "contentType" | "attachments">): boolean {
  if ((m.contentType ?? "").toLowerCase().includes("sticker")) return true;
  return (m.attachments ?? []).some((a) => isStickerAttachment(a));
}

function pickUrlFromObj(obj: Record<string, unknown> | null | undefined): string | null {
  if (!obj) return null;
  for (const key of ["stickerWebpUrl", "stickerUrl", "sticker_url", "url", "href", "src", "thumbnailUrl", "thumb"]) {
    const v = obj[key];
    if (typeof v === "string") {
      const safe = safeMediaUrl(v);
      if (safe && !isWhatsappMediaUrl(safe)) return safe;
    }
  }
  return null;
}

function isTelegramChannelName(channel: string | null | undefined): boolean {
  const ch = (channel ?? "").trim().toLowerCase();
  return ch === "telegram" || ch === "tg";
}

function safeDirectMediaUrl(url: string | null | undefined): string | null {
  const safe = safeMediaUrl(url);
  return safe !== null && !isWhatsappMediaUrl(safe) ? safe : null;
}

function positiveId(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return n > 0 ? n : null;
  }
  return null;
}

/**
 * The sticker image of a message: its URL (attachment `remoteUrl`/`thumbnailUrl`, or `stickerUrl`/`url`/`href` of the
 * content) and, when there is no URL, its id (`stickerId`/`sticker_id`/`id`/`providerAttachmentId`) so the bubble can
 * ask `ConversationNetwork.stickerDetail` for it.
 */
export function extractStickerInfo(m: TimelineMessage): { url: string | null; stickerId: number | null; attachmentId: number | null } {
  const atts = m.attachments ?? [];
  const stickerAtt = atts.find((a) => isStickerAttachment(a)) ?? atts[0] ?? null;
  // RS #554: never surface encrypted `*.whatsapp.net` ciphertext URLs directly to `<Image src>`.
  const url =
    safeDirectMediaUrl(stickerAtt?.remoteUrl) ??
    safeDirectMediaUrl(stickerAtt?.thumbnailUrl) ??
    pickUrlFromObj(m.content);
  const attExtra = (stickerAtt ?? {}) as unknown as Record<string, unknown>;
  const stickerId =
    positiveId(m.content?.stickerId) ??
    positiveId(m.content?.sticker_id) ??
    positiveId(m.content?.id) ??
    positiveId(m.content?.providerAttachmentId) ??
    positiveId(attExtra.stickerId) ??
    positiveId(attExtra.providerAttachmentId);
  return { url, stickerId, attachmentId: stickerAtt?.id ?? null };
}

export function collectGalleryImages(
  messages: TimelineMessage[],
  resolvedMedia: Record<number, AttachmentMediaPayload>,
  thumbs?: ThumbnailState,
): GalleryImageItem[] {
  const items: GalleryImageItem[] = [];
  for (const m of messages) {
    if (isRecalledMessage(m) || isStickerMessage(m)) continue;
    for (const att of messageImageAttachments(m)) {
      const cached = resolvedMedia[att.id];
      const legacyThumbnailSrc = safeDirectMediaUrl(att.thumbnailUrl);
      const remoteSrc = safeMediaUrl(att.remoteUrl);
      // RS #554: WhatsApp `*.whatsapp.net` URLs are E2E-encrypted `.enc` blobs; never pass directly to `<Image src>`.
      const directRemoteSrc = isWhatsappMediaUrl(remoteSrc) ? null : remoteSrc;
      const requiresWorkerDecrypt = isWhatsappMediaAttachment(att, m.channel) || isTelegramChannelName(m.channel);
      // RS #454: a thumbnail that is really the original is replaced by the <=320px file (or `""` + pending until it is there).
      let thumbnailSrc = legacyThumbnailSrc;
      let thumbPending = false;
      if (thumbs !== undefined && needsLocalThumbnail(att, m.channel)) {
        const t = thumbs.resolved[att.id]?.dataUrl;
        if (typeof t === "string" && t !== "") thumbnailSrc = t;
        else if (!thumbs.failed.has(att.id)) {
          thumbnailSrc = null;
          thumbPending = true;
        }
      }
      // Sharp copy first: the lightbox must not stay stuck on the small thumbnail (RS #414).
      const src = cached?.dataUrl ?? directRemoteSrc ?? legacyThumbnailSrc ?? "";
      // RS #451 / #554: a valid sharp non-encrypted `remoteUrl` is already the best copy, while WhatsApp E2E,
      // Telegram, and local-only spool photos must resolve through their worker into a decrypted `file://` URL.
      const needsFullMedia =
        !cached?.dataUrl &&
        directRemoteSrc === null &&
        (!!att.localPath || requiresWorkerDecrypt) &&
        (src === "" || (legacyThumbnailSrc !== null && src === legacyThumbnailSrc));
      items.push({
        key: `${m.id}-${att.id}`,
        attachmentId: att.id,
        messageId: m.id,
        src,
        thumbnailSrc,
        ...(thumbPending ? { thumbPending: true } : {}),
        needsFullMedia,
        localPath: cached?.localPath ?? att.localPath ?? null,
        remoteUrl: remoteSrc,
        fileName: cached?.fileName ?? att.fileName ?? `anh-${att.id}.jpg`,
        caption: m.textContent?.trim() || null,
        timestamp: m.occurredAt,
      });
    }
  }
  return items;
}

// ---- Multi-image collage grouping & jump-index helpers (RS-V4 #362) ----

export const COLLAGE_MAX_GAP_MS = 90_000;
/** Consecutive messages of one sender within this gap form a cluster (name/avatar once, tighter spacing). */
export const CLUSTER_MAX_GAP_MS = 120_000;

export type TimelineMessageWithSender = TimelineMessage & {
  senderIdentityId?: number | null;
  senderExternalId?: string | null;
  senderAvatarUrl?: string | null;
};

export interface CollageImageEntry {
  messageId: number;
  att: ConversationAttachment;
  occurredAt: string;
}

export interface TimelineDisplayRow {
  /** Stable key for virtualized `<List>` cells (`String(firstMessage.id)`). */
  key: string;
  /** Primary message rendered by `MessageBubble`. */
  message: TimelineMessage;
  /** All messages represented by this display row (`length >= 2` when consecutive image-only messages coalesce). */
  messages: TimelineMessage[];
  /** Ordered image attachments across `messages` (each paired with its owning `messageId`). */
  collageImages: CollageImageEntry[];
  /** Display timestamp for the bubble footer (newest `occurredAt` in a coalesced album). */
  occurredAt: string;
  /** True when >= 2 consecutive image-only messages were coalesced into a single album bubble. */
  isCoalescedAlbum: boolean;
  /** `date_separator` rows carry no bubble: only `dateKey`/`dateLabel` (`message` is the day's first message). */
  kind: "message" | "date_separator";
  /** `YYYY-MM-DD` of the day (machine time zone) for `date_separator` rows. */
  dateKey?: string;
  /** "Hôm nay" / "Hôm qua" / "dd/MM/yyyy" for `date_separator` rows. */
  dateLabel?: string;
  /** First bubble of a same-sender cluster (3-minute rule): shows name and avatar. */
  isClusterStart: boolean;
  /** Later bubble of a cluster: hides the repeated name/avatar and tightens the gap above. */
  isClusterContinuation: boolean;
  /** Last bubble of its cluster (no continuation follows): keeps its full bottom corner (RS #494 seamless corners). */
  isClusterEnd: boolean;
}

export type CollageLayoutKind = "none" | "single" | "two_col" | "one_plus_two" | "grid_2x2" | "grid_2x2_more";

export function collageLayoutKind(count: number): CollageLayoutKind {
  if (count <= 0) return "none";
  if (count === 1) return "single";
  if (count === 2) return "two_col";
  if (count === 3) return "one_plus_two";
  if (count === 4) return "grid_2x2";
  return "grid_2x2_more";
}

const IMAGE_RAW_TYPES = new Set(["chat.photo", "photo", "image", "imagemessage"]);

function contentRecord(raw: unknown): Record<string, unknown> | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(t);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function httpUrlOf(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  return /^https?:\/\//i.test(t) && !/[\u0000-\u001f\u007f\s<>'"`\\]/.test(t) ? t : null;
}

/**
 * #446: a photo bubble whose row has no image attachment (older data, a failed download) but whose parsed `content`
 * carries a usable `href` / `url` / `thumb`. Returns one synthetic attachment (`id <= 0`, so nothing calls
 * `downloadAttachment` with a made-up id) that the bubble shows straight from the remote URL and the lightbox opens, or `null`.
 */
export function fallbackImageAttachment(m: TimelineMessage): ConversationAttachment | null {
  if (isRecalledMessage(m) || isStickerMessage(m)) return null;
  if ((m.attachments ?? []).some((a) => isImageAttachment(a))) return null;
  const contentType = (m.contentType ?? "").trim().toLowerCase();
  const rawType = (m.rawMsgType ?? "").trim().toLowerCase();
  if (contentType !== "image" && !IMAGE_RAW_TYPES.has(rawType)) return null;
  const content = contentRecord(m.content);
  if (!content) return null;
  const params = contentRecord(content.params);
  const href = httpUrlOf(content.href) ?? httpUrlOf(content.url) ?? httpUrlOf(params?.href) ?? httpUrlOf(params?.url);
  const thumb = httpUrlOf(content.thumb) ?? httpUrlOf(content.thumbnail) ?? httpUrlOf(params?.thumb);
  const remote = href ?? thumb;
  if (remote === null) return null;
  return {
    id: -Math.abs(m.id || 1),
    mediaType: "image",
    mimeType: "image/*",
    fileName: null,
    sizeBytes: null,
    localPath: null,
    remoteUrl: remote,
    thumbnailUrl: thumb ?? remote,
  };
}

/** The image attachments of a bubble: the real ones, else the #446 `content.href/thumb` fallback. */
export function messageImageAttachments(m: TimelineMessage): ConversationAttachment[] {
  if (isRecalledMessage(m) || isStickerMessage(m)) return [];
  const real = (m.attachments ?? []).filter((a) => isImageAttachment(a));
  if (real.length > 0) return real;
  const fb = fallbackImageAttachment(m);
  return fb ? [fb] : [];
}

/** RS #543: image attachments of a recalled message when "show recalled original" is turned on. */
export function recalledImageAttachments(m: TimelineMessage): ConversationAttachment[] {
  if (!isRecalledMessage(m) || isStickerMessage(m)) return [];
  return (m.attachments ?? []).filter((a) => isImageAttachment(a));
}

function isCoalesceableImageOnlyMessage(m: TimelineMessage): boolean {
  if (isRecalledMessage(m) || isStickerMessage(m)) return false;
  if ((m.textContent?.trim() ?? "") !== "") return false;
  if ((m.replyTarget ?? m.replyTo) != null) return false;
  const atts = m.attachments ?? [];
  const imgs = atts.filter((a) => isImageAttachment(a));
  if (imgs.length === 0) return false;
  const files = atts.filter((a) => !isImageAttachment(a) && !isStickerAttachment(a));
  return files.length === 0;
}

function collageSenderKey(m: TimelineMessage): string {
  const raw = m as TimelineMessageWithSender;
  if (typeof raw.senderIdentityId === "number" && Number.isFinite(raw.senderIdentityId)) {
    return `id:${raw.senderIdentityId}`;
  }
  return `name:${(m.senderDisplayName ?? "").trim().toLowerCase()}`;
}

function canCoalesceImageMessages(
  prev: TimelineMessage,
  next: TimelineMessage,
  fallbackChannel: string,
  maxGapMs: number,
): boolean {
  if (!isCoalesceableImageOnlyMessage(prev) || !isCoalesceableImageOnlyMessage(next)) return false;
  if ((prev.direction ?? "").toLowerCase() !== (next.direction ?? "").toLowerCase()) return false;
  const prevCh = normalizeChannelKey(prev.channel || fallbackChannel);
  const nextCh = normalizeChannelKey(next.channel || fallbackChannel);
  if (prevCh !== nextCh) return false;
  if (collageSenderKey(prev) !== collageSenderKey(next)) return false;
  const prevMs = parseTimestampMs(prev.occurredAt);
  const nextMs = parseTimestampMs(next.occurredAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false;
  return Math.abs(nextMs - prevMs) <= maxGapMs;
}

function canClusterMessages(prev: TimelineMessage, next: TimelineMessage, fallbackChannel: string): boolean {
  if (isRecalledMessage(prev) || isRecalledMessage(next)) return false;
  if ((prev.direction ?? "").toLowerCase() !== (next.direction ?? "").toLowerCase()) return false;
  if (normalizeChannelKey(prev.channel || fallbackChannel) !== normalizeChannelKey(next.channel || fallbackChannel)) {
    return false;
  }
  if (collageSenderKey(prev) !== collageSenderKey(next)) return false;
  const prevMs = parseTimestampMs(prev.occurredAt);
  const nextMs = parseTimestampMs(next.occurredAt);
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false;
  if (localDateKey(prevMs) !== localDateKey(nextMs)) return false;
  return Math.abs(nextMs - prevMs) <= CLUSTER_MAX_GAP_MS;
}

/**
 * Groups timeline messages into display rows for Zalo, WhatsApp, Messenger, Email and Telegram:
 * - Single messages with `>= 2` images keep their own row with `collageImages.length >= 2`.
 * - Consecutive image-only messages (no text, no files, no reply quote, not recalled/sticker)
 *   from the same sender, direction and channel within `maxGapMs` (default 90s) coalesce into
 *   one album row.
 * - Consecutive rows of the same sender, direction, channel and day within 2 minutes (RS #494) are a cluster:
 *   `isClusterStart` on the first, `isClusterContinuation` on the rest.
 * - With `nowMs`, a `date_separator` row ("Hôm nay", "Hôm qua", "dd/MM/yyyy" in the machine's time zone)
 *   precedes the first message of every day. Without it the rows are bubbles only.
 */
export function groupTimelineDisplayRows(
  messages: readonly TimelineMessage[],
  opts?: { fallbackChannel?: string; maxGapMs?: number; nowMs?: number },
): TimelineDisplayRow[] {
  const fallbackChannel = opts?.fallbackChannel ?? "";
  const maxGapMs = opts?.maxGapMs ?? COLLAGE_MAX_GAP_MS;
  const nowMs = opts?.nowMs;
  const rows: TimelineDisplayRow[] = [];
  let lastDateKey = "";
  let prevBubble: TimelineDisplayRow | null = null;

  for (const m of messages) {
    const imgs = messageImageAttachments(m).map((att) => ({
      messageId: m.id,
      att,
      occurredAt: m.occurredAt,
    }));
    const prevRow = rows[rows.length - 1];
    const prevLastMsg = prevRow && prevRow.kind === "message" ? prevRow.messages[prevRow.messages.length - 1] : null;
    if (prevRow && prevLastMsg && canCoalesceImageMessages(prevLastMsg, m, fallbackChannel, maxGapMs)) {
      prevRow.messages.push(m);
      prevRow.collageImages.push(...imgs);
      prevRow.occurredAt = m.occurredAt;
      prevRow.isCoalescedAlbum = true;
      continue;
    }

    const dateKey = localDateKey(parseTimestampMs(m.occurredAt));
    if (nowMs !== undefined && dateKey !== "" && dateKey !== lastDateKey) {
      rows.push({
        key: `sep-${dateKey}`,
        message: m,
        messages: [],
        collageImages: [],
        occurredAt: m.occurredAt,
        isCoalescedAlbum: false,
        kind: "date_separator",
        dateKey,
        dateLabel: dateSeparatorLabel(m.occurredAt, nowMs),
        isClusterStart: false,
        isClusterContinuation: false,
        isClusterEnd: true,
      });
      prevBubble = null;
    }
    if (dateKey !== "") lastDateKey = dateKey;

    const continues =
      prevBubble !== null && canClusterMessages(prevBubble.messages[prevBubble.messages.length - 1], m, fallbackChannel);
    const row: TimelineDisplayRow = {
      key: String(m.id),
      message: m,
      messages: [m],
      collageImages: imgs,
      occurredAt: m.occurredAt,
      isCoalescedAlbum: false,
      kind: "message",
      isClusterStart: !continues,
      isClusterContinuation: continues,
      isClusterEnd: true,
    };
    if (continues && prevBubble !== null) prevBubble.isClusterEnd = false;
    rows.push(row);
    prevBubble = row;
  }
  return rows;
}

// ---- Chat bubble UX helpers (RS-V4 #402): outbound status, "new messages below" counting ----

/**
 * The six footer states of an outbound message (RS #426, same on Zalo, WhatsApp, Messenger and Email):
 * `sending` (queued/sending, clock), `sent` (one grey tick), `delivered` (two grey ticks), `read` (two blue ticks),
 * `failed` (red alert). A recalled message has no footer status (`null`; the bubble shows "đã thu hồi").
 */
export type OutboundStatusKind = "sending" | "sent" | "delivered" | "read" | "failed";

/** The footer status of an outbound message, or `null` (inbound, recalled, or a status the core has not set). */
export function outboundStatusKind(m: Pick<TimelineMessage, "direction" | "status"> & Partial<TimelineMessage>): OutboundStatusKind | null {
  if ((m.direction ?? "").toLowerCase() !== "outbound" || isRecalledMessage(m)) return null;
  const st = (m.status ?? "").trim().toLowerCase();
  if (st === "sending" || st === "queued" || st === "pending") return "sending";
  // Defensive: an old outbound row that still carries the inbound `received` status shows as sent, never as nothing.
  if (st === "sent" || st === "received") return "sent";
  if (st === "delivered") return "delivered";
  if (st === "read" || st === "seen") return "read";
  if (st === "failed" || st === "error") return "failed";
  return null;
}

/** How far from the end (points) the chat still counts as "at the bottom" (follows new messages). */
export const SCROLL_BOTTOM_THRESHOLD = 96;

/** Incoming (not mine) messages in `incoming` that `known` does not hold yet: the "N tin mới" count. */
export function countNewInboundMessages(
  known: readonly Pick<TimelineMessage, "id">[],
  incoming: readonly TimelineMessage[],
): number {
  const seen = new Set<number>(known.map((m) => m.id));
  let n = 0;
  for (const m of incoming) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    if ((m.direction ?? "").toLowerCase() !== "outbound") n += 1;
  }
  return n;
}

/** "5 tin mới", "99+ tin mới" for the floating scroll button's badge. */
export function formatUnreadBelow(count: number): string {
  return `${count > 99 ? "99+" : String(Math.max(0, Math.trunc(count)))} tin mới`;
}

/** Resolves the virtualized `<List>` index containing `targetMessageId` (including messages coalesced inside a collage). */
export function findDisplayRowIndexForMessageId(
  rows: readonly TimelineDisplayRow[],
  targetMessageId: number,
): number {
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.kind !== "message") continue;
    if (row.message.id === targetMessageId || row.messages.some((m) => m.id === targetMessageId)) {
      return i;
    }
  }
  return -1;
}

// ---- Reaction helpers (RS #124) ----

export interface QuickReactionOption {
  code: string;
  emoji: string;
  label: string;
}

export const QUICK_REACTIONS: QuickReactionOption[] = [
  { code: "like", emoji: "👍", label: "Thích" },
  { code: "heart", emoji: "❤️", label: "Yêu thích" },
  { code: "haha", emoji: "😂", label: "Haha" },
  { code: "wow", emoji: "😮", label: "Ngạc nhiên" },
  { code: "cry", emoji: "😢", label: "Buồn" },
  { code: "angry", emoji: "😡", label: "Phẫn nộ" },
  { code: "thanks", emoji: "🙏", label: "Cảm ơn" },
];

/**
 * Zalo's extended reaction tokens (the `REACT_TBL` of `rul-core/zalo`, zca-js `Reactions`) -> the emoji a pill shows (RS #435).
 * Keys are lowercase (lookups lowercase the raw token). They are display-only: `reactionIconToCode` leaves them as the raw
 * token, so the channel round-trips exactly what Zalo sent. A token missing here falls back to its raw text, never to "".
 */
export const ZALO_EXTENDED_REACTION_EMOJI: Readonly<Record<string, string>> = {
  "/-weak": "👎",
  "/-bad": "👎",
  ":')": "😂",
  ":-*": "😘",
  ":((": "😢",
  ":--|": "😐",
  "x-)": "😝",
  "8-)": "😎",
  "b-)": "😎",
  ";-d": "😁",
  ";xx": "🥰",
  "p-(": "😔",
  "|-)": "😴",
  ";-)": "😉",
  ":-bye": "👋",
  ":wipe": "😅",
  ":-dig": "🤏",
  "&-(": "😰",
  ":handclap": "👏",
  ">-|": "😠",
  ":-f": "😛",
  ":-l": "😏",
  ":-r": "😒",
  ";-/": "😕",
  ";-x": "🤐",
  ":-o": "😮",
  ";-s": "😵",
  ";-a": "😱",
  ":-<": "🥺",
  ":))": "😆",
  "$-)": "🤑",
  "/-break": "💔",
  "/-shit": "💩",
  "/-li": "🧧",
  "/-ok": "👌",
  "/-v": "✌️",
  "/-punch": "👊",
  "/-share": "🤝",
  "_()_": "🙏",
  "/-beer": "🍺",
  "/-rose": "🌹",
  "/-fade": "🥀",
  "/-bd": "🎂",
  "/-bome": "💣",
  "/-no": "🙅",
  "/-loveu": "🤟",
  "--b": "😅",
};

/** Every spelling of a reaction (code, Unicode or Zalo token) -> the one emoji shown on a pill. */
const REACTION_TO_EMOJI: Record<string, string> = {
  ...ZALO_EXTENDED_REACTION_EMOJI,
  like: "👍",
  "👍": "👍",
  "/-strong": "👍",
  "/:strong": "👍",
  heart: "❤️",
  love: "❤️",
  care: "❤️",
  "❤️": "❤️",
  "❤": "❤️",
  "/-heart": "❤️",
  haha: "😂",
  "😂": "😂",
  "😆": "😂",
  ":>": "😂",
  wow: "😮",
  "😮": "😮",
  ":o": "😮",
  cry: "😢",
  sad: "😢",
  "😢": "😢",
  "😭": "😢",
  ":-((": "😢",
  ":-(": "😢",
  ":-(()": "😢",
  angry: "😡",
  "😡": "😡",
  ":-h": "😡",
  thanks: "🙏",
  pray: "🙏",
  "🙏": "🙏",
  "/-thanks": "🙏",
};

/** Every spelling of a reaction -> the code the core stores and the channel is sent (`like`..`thanks`). */
const REACTION_TO_CODE: Record<string, string> = {
  like: "like",
  "👍": "like",
  "/-strong": "like",
  "/:strong": "like",
  heart: "heart",
  love: "heart",
  care: "heart",
  "❤️": "heart",
  "❤": "heart",
  "/-heart": "heart",
  haha: "haha",
  "😂": "haha",
  "😆": "haha",
  ":>": "haha",
  wow: "wow",
  "😮": "wow",
  ":o": "wow",
  cry: "cry",
  sad: "cry",
  "😢": "cry",
  "😭": "cry",
  ":-((": "cry",
  ":-(": "cry",
  ":-(()": "cry",
  angry: "angry",
  "😡": "angry",
  ":-h": "angry",
  thanks: "thanks",
  pray: "thanks",
  "🙏": "thanks",
  "/-thanks": "thanks",
};

export function normalizeReactionEmoji(raw: string): string {
  const key = raw.trim().toLowerCase();
  return REACTION_TO_EMOJI[key] ?? REACTION_TO_EMOJI[raw.trim()] ?? raw.trim();
}

export function reactionIconToCode(icon: string): string {
  const trimmed = icon.trim();
  return REACTION_TO_CODE[trimmed.toLowerCase()] ?? REACTION_TO_CODE[trimmed] ?? trimmed;
}

// ---- Forward & delete helpers (RS #124) ----

export function filterForwardTargets(
  inbox: InboxItem[],
  sourceConversationId: number | null | undefined,
  query: string,
): ForwardTargetOption[] {
  const q = query.trim().toLowerCase();
  const seen = new Set<number>();
  const out: ForwardTargetOption[] = [];
  for (const item of inbox) {
    for (const rt of item.replyTargets) {
      if (sourceConversationId && rt.conversationId === sourceConversationId) continue;
      if (seen.has(rt.conversationId)) continue;
      if (q !== "") {
        const hay = `${item.title} ${rt.channel} ${rt.accountDisplayName ?? ""}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      seen.add(rt.conversationId);
      out.push({
        conversationId: rt.conversationId,
        title: item.title,
        channel: rt.channel,
        accountDisplayName: rt.accountDisplayName,
        kind: rt.conversationKind,
      });
    }
  }
  return out;
}

export function buildDeleteConversationRequest(item: InboxItem): {
  conversationId: number | null;
  identityId: number | null;
  leadId: number | null;
} {
  if (typeof item.conversationId === "number" && item.conversationId > 0) {
    return { conversationId: item.conversationId, identityId: null, leadId: null };
  }
  if (typeof item.identityId === "number" && item.identityId > 0) {
    return { conversationId: null, identityId: item.identityId, leadId: null };
  }
  if (typeof item.leadId === "number" && item.leadId > 0) {
    return { conversationId: null, identityId: null, leadId: item.leadId };
  }
  const fallbackConvId = item.replyTargets[0]?.conversationId ?? null;
  return { conversationId: fallbackConvId, identityId: null, leadId: null };
}

// ---- Lead linking helpers (UI-47) ----

export function resolveIdentityId(item: InboxItem): number | null {
  if (typeof item.identityId === "number" && item.identityId > 0) return item.identityId;
  const first = item.participants?.[0]?.identityId;
  return typeof first === "number" && first > 0 ? first : null;
}

const PHONE_RE = /^\+?[0-9][0-9\s.-]{6,19}$/;

/**
 * Phone to pre-fill when creating a lead from a conversation. A `kind: "unknown"` conversation has no
 * participants, so its title (or subtitle) is the number the sender wrote from when it looks like a phone.
 */
export function resolveInitialPhone(item: InboxItem): string {
  const ext = item.participants?.[0]?.externalId?.trim() ?? "";
  if (/^[+0-9][0-9\s-]{6,18}$/.test(ext)) return ext;
  for (const raw of [item.title, (item as { subtitle?: unknown }).subtitle]) {
    const text = typeof raw === "string" ? raw.trim() : "";
    // The core names an unknown contact "Unknown (<number>)", and a WhatsApp one by its JID ("<number>@s.whatsapp.net").
    const candidate = text
      .replace(/^Unknown\s*\((.+)\)$/i, "$1")
      .replace(/@s\.whatsapp\.net$/i, "")
      .trim();
    if (PHONE_RE.test(candidate)) return candidate;
  }
  return "";
}

export function validateNewLeadForm(name: string): string | null {
  return name.trim() === "" ? "Cần nhập tên khách hàng." : null;
}

/**
 * RS #479 PR B: a newsletter row has no reply target (it cannot be answered), so its timeline is read by its own
 * conversation id. Null for every other row (those read through their reply target / lead / identity as before).
 */
export function newsletterConversationId(item: InboxItem | null): number | null {
  if (!item || item.kind !== "newsletter") return null;
  return typeof item.conversationId === "number" && item.conversationId > 0 ? item.conversationId : null;
}

export function itemConversationIds(item: InboxItem): number[] {
  const ids = new Set<number>();
  if (typeof item.conversationId === "number" && item.conversationId > 0) ids.add(item.conversationId);
  for (const t of item.replyTargets) {
    if (typeof t.conversationId === "number" && t.conversationId > 0) ids.add(t.conversationId);
  }
  return Array.from(ids);
}

export function mergePinnedMessages(lists: PinnedMessage[][]): PinnedMessage[] {
  const seen = new Map<number, PinnedMessage>();
  for (const list of lists) {
    for (const p of list) seen.set(p.messageId, p);
  }
  return Array.from(seen.values()).sort((a, b) => {
    if (a.pinnedAt !== b.pinnedAt) return b.pinnedAt.localeCompare(a.pinnedAt);
    return b.id - a.id;
  });
}

// ---- In-thread search helpers (UI-48) ----

export function findThreadMatches(messages: TimelineMessage[], query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];
  const matches: number[] = [];
  for (const m of messages) {
    const body = bodyOf(m).toLowerCase();
    const raw = (m.textContent ?? "").toLowerCase();
    const formatted = formatEmoticons(m.textContent).toLowerCase();
    if (body.includes(needle) || raw.includes(needle) || formatted.includes(needle)) matches.push(m.id);
  }
  return matches;
}

export function stepMatchIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return 0;
  return ((current + delta) % total + total) % total;
}

// ---- Quick templates helpers (UI-48) ----

export const MAX_QUICK_TEMPLATES = 500;

export interface SlashToken {
  start: number;
  end: number;
  query: string;
}

export function findSlashToken(value: string, caret: number): SlashToken | null {
  if (caret < 0 || caret > value.length) return null;
  for (let i = caret - 1; i >= 0; i -= 1) {
    const ch = value[i];
    if (/\s/.test(ch)) return null;
    if (ch === "/") {
      const boundary = i === 0 || /\s/.test(value[i - 1]);
      return boundary ? { start: i, end: caret, query: value.slice(i + 1, caret) } : null;
    }
  }
  return null;
}

export function replaceSlashToken(
  value: string,
  token: SlashToken,
  body: string,
): { value: string; caret: number } {
  const before = value.slice(0, token.start);
  const after = value.slice(token.end);
  return { value: before + body + after, caret: token.start + body.length };
}

export function rankQuickTemplates(items: QuickTemplate[], query: string): QuickTemplate[] {
  const active = items.filter((item) => item.isActive);
  const q = query.trim().toLowerCase();
  if (q === "") {
    return [...active].sort((a, b) =>
      b.usageCount !== a.usageCount ? b.usageCount - a.usageCount : a.shortcut.localeCompare(b.shortcut),
    );
  }
  const ranked: { item: QuickTemplate; tier: number }[] = [];
  for (const item of active) {
    const shortcut = item.shortcut.toLowerCase();
    const title = item.title.toLowerCase();
    const category = item.category?.toLowerCase() ?? "";
    const body = item.bodyText.toLowerCase();
    let tier = 0;
    if (shortcut === q) tier = 1;
    else if (shortcut.startsWith(q)) tier = 2;
    else if (shortcut.includes(q)) tier = 3;
    else if (title.includes(q) || category.includes(q) || body.includes(q)) tier = 4;
    if (tier > 0) ranked.push({ item, tier });
  }
  ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (b.item.usageCount !== a.item.usageCount) return b.item.usageCount - a.item.usageCount;
    return a.item.shortcut.localeCompare(b.item.shortcut);
  });
  return ranked.map((entry) => entry.item);
}

export interface QuickTemplateDraft {
  shortcut: string;
  title: string;
  bodyText: string;
  category: string;
  isActive: boolean;
}

export type QuickTemplateValidation =
  | { ok: true; value: { shortcut: string; title: string; bodyText: string; category: string | null; isActive: boolean } }
  | { ok: false; error: string };

export function validateQuickTemplate(
  draft: QuickTemplateDraft,
  existing: QuickTemplate[],
  editingId: number | null,
): QuickTemplateValidation {
  let shortcut = draft.shortcut.trim();
  if (shortcut.startsWith("/")) shortcut = shortcut.slice(1).trim();
  if (shortcut === "") return { ok: false, error: "Cần nhập phím tắt (ví dụ: baogia)." };
  if (/\s/.test(shortcut)) return { ok: false, error: "Phím tắt không được chứa khoảng trắng." };
  const title = draft.title.trim();
  if (title === "") return { ok: false, error: "Cần nhập tiêu đề mẫu." };
  const bodyText = draft.bodyText.trim();
  if (bodyText === "") return { ok: false, error: "Cần nhập nội dung mẫu." };
  const dup = existing.some(
    (t) => t.shortcut.toLowerCase() === shortcut.toLowerCase() && (editingId === null || t.id !== editingId),
  );
  if (dup) return { ok: false, error: `Phím tắt "/${shortcut}" đã tồn tại.` };
  const category = draft.category.trim();
  return {
    ok: true,
    value: { shortcut, title, bodyText, category: category === "" ? null : category, isActive: draft.isActive },
  };
}

// ---- Facebook 24-Hour Policy Gate (UI-48) ----

export const WINDOW_MS = 24 * 60 * 60 * 1000;
export const HUMAN_AGENT_WINDOW_MS = 7 * WINDOW_MS;
const CLOCK_SKEW_GUARD_MS = 5 * 60 * 1000;

export const FACEBOOK_MESSAGE_TAGS = [
  { value: "HUMAN_AGENT", label: "HUMAN_AGENT (CSKH trong 7 ngày)" },
] as const;

export type FacebookMessageTag = (typeof FACEBOOK_MESSAGE_TAGS)[number]["value"];

export interface FacebookWindowStatus {
  freeWindow: boolean;
  humanAgentEligible: boolean;
  remainingMs: number;
}

export function evaluateFacebookWindow(
  lastInboundAt: number | string | null | undefined,
  nowMs: number,
): FacebookWindowStatus {
  let ms: number;
  if (typeof lastInboundAt === "number") {
    ms = lastInboundAt;
  } else if (typeof lastInboundAt === "string" && lastInboundAt.trim() !== "") {
    ms = Date.parse(lastInboundAt);
  } else {
    return { freeWindow: false, humanAgentEligible: false, remainingMs: 0 };
  }
  if (!Number.isFinite(ms)) return { freeWindow: false, humanAgentEligible: false, remainingMs: 0 };
  if (ms - nowMs > CLOCK_SKEW_GUARD_MS) {
    return { freeWindow: false, humanAgentEligible: false, remainingMs: 0 };
  }
  const elapsed = nowMs - ms;
  const remainingMs = Math.max(0, WINDOW_MS - elapsed);
  return {
    freeWindow: elapsed < WINDOW_MS,
    humanAgentEligible: elapsed >= 0 && elapsed < HUMAN_AGENT_WINDOW_MS,
    remainingMs,
  };
}

export function validateFacebookOutbound(
  status: FacebookWindowStatus,
  selectedTag: string | null,
): { allowed: boolean; reason: string | null } {
  if (status.freeWindow) return { allowed: true, reason: null };
  if (!status.humanAgentEligible) {
    return {
      allowed: false,
      reason: "Đã quá cửa sổ 7 ngày của Facebook Messenger. Chỉ gửi được khi khách nhắn tin lại.",
    };
  }
  if (selectedTag === "HUMAN_AGENT") return { allowed: true, reason: null };
  return {
    allowed: false,
    reason: "Đã quá 24 giờ kể từ tin nhắn cuối của khách. Chọn thẻ HUMAN_AGENT để tiếp tục gửi.",
  };
}

export function formatRemainingHm(remainingMs: number): string {
  const safe = Math.max(0, remainingMs);
  const h = Math.floor(safe / (60 * 60 * 1000));
  const m = Math.floor((safe % (60 * 60 * 1000)) / 60_000);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

export function resolveFacebookLastInboundAt(
  target: InboxReplyTarget | null,
  messages: TimelineMessage[],
): string | null {
  if (!target || target.channel !== "messenger") return null;
  if (target.lastInboundAt && target.lastInboundAt.trim() !== "") return target.lastInboundAt;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.direction === "inbound" && (m.channel === undefined || m.channel === "messenger")) {
      return m.occurredAt;
    }
  }
  return null;
}

// ---- Staged attachment queue helpers (UI-48) ----

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function attachmentTypeLabel(mediaType: string): string {
  const t = mediaType.toLowerCase();
  if (t === "image") return "Ảnh";
  if (t === "video") return "Video";
  if (t === "audio" || t === "voice") return "Âm thanh";
  return "Tệp";
}

export function parseAttachmentPaths(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

/**
 * RS #494: indices of the date separators that stick to the top of the timeline.
 * The OLDEST separator (index 0) never sticks: with `initialScrollAtEnd` the list rests a little scrolled, and a pinned
 * pill would sit on top of the first bubble's text. Every later day still pins while its messages scroll under it.
 */
export function stickyDateSeparatorIndices(rows: ReadonlyArray<{ kind: string }>): number[] {
  const out: number[] = [];
  rows.forEach((r, i) => {
    if (r.kind === "date_separator" && i > 0) out.push(i);
  });
  return out;
}
