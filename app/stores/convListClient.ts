/**
 * RS #426 (Track 3): the screens' view of the conversation-list ops (pin, mute, mark unread, batch writers, shared
 * media). Each call goes through `coreBridge.ts`; when the worker has no such op (`CoreError("unavailable")`, or a
 * `-104` answer) the call falls back to what the older commands can do, or answers `null` so the screen derives the
 * data itself (shared media from the loaded timeline).
 */
import { ConversationActions, Conversations } from "./coreBridge";
import { buildDeleteConversationRequest, type InboxItem } from "./conversationAdv";
import type { ConversationAttachment, TimelineMessage } from "./format";

export interface ListTarget {
  conversationId?: number | null;
  identityId?: number | null;
  leadId?: number | null;
}

/** The target of an inbox row: its conversation, else identity, else lead. */
export function targetOf(item: InboxItem): ListTarget {
  const r = buildDeleteConversationRequest(item);
  return r;
}

export function isUnavailable(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return code === "unavailable" || code === -104 || code === "unsupported" || code === "not_found_op";
}

function ids(reply: unknown): number[] {
  const v = reply !== null && typeof reply === "object" ? (reply as { conversationIds?: unknown }).conversationIds : undefined;
  return Array.isArray(v) ? v.filter((n): n is number => typeof n === "number") : [];
}

export interface PinResult { conversationIds: number[]; isPinned: boolean; pinnedAt: string | null }
export interface MuteResult { conversationIds: number[]; isMuted: boolean; mutedUntil: string | null }

export async function setPinned(item: InboxItem, pinned: boolean): Promise<PinResult> {
  const r = (await ConversationActions.setConversationPinned({ ...targetOf(item), pinned })) as Partial<PinResult> | null;
  return {
    conversationIds: ids(r),
    isPinned: typeof r?.isPinned === "boolean" ? r.isPinned : pinned,
    pinnedAt: typeof r?.pinnedAt === "string" ? r.pinnedAt : pinned ? new Date().toISOString() : null,
  };
}

export async function setMuted(item: InboxItem, muted: boolean, mutedUntil?: string): Promise<MuteResult> {
  const r = (await ConversationActions.setConversationMuted({ ...targetOf(item), muted, mutedUntil })) as Partial<MuteResult> | null;
  return {
    conversationIds: ids(r),
    isMuted: typeof r?.isMuted === "boolean" ? r.isMuted : muted,
    mutedUntil: typeof r?.mutedUntil === "string" ? r.mutedUntil : null,
  };
}

export async function markUnread(item: InboxItem): Promise<void> {
  await Conversations.markUnread(item.key);
}

export interface BatchSummary { count: number; ids: number[] }

const BATCH_CHUNK_SIZE = 200;

/** Batch delete; chunks at 200 (worker cap), and an older worker without the op deletes one by one. */
export async function batchDelete(items: InboxItem[]): Promise<BatchSummary> {
  const targets = items.map(targetOf);
  try {
    let totalCount = 0;
    const allIds: number[] = [];
    for (let i = 0; i < targets.length; i += BATCH_CHUNK_SIZE) {
      const slice = targets.slice(i, i + BATCH_CHUNK_SIZE);
      const r = (await ConversationActions.batchDeleteConversations(slice)) as { deletedCount?: number } | null;
      totalCount += typeof r?.deletedCount === "number" ? r.deletedCount : slice.length;
      allIds.push(...ids(r));
    }
    return { count: totalCount, ids: allIds };
  } catch (e) {
    if (!isUnavailable(e)) throw e;
  }
  let count = 0;
  for (const t of targets) {
    await ConversationActions.deleteConversation(t);
    count += 1;
  }
  return { count, ids: [] };
}

/** Batch mark read; chunks at 200 (worker cap), and an older worker marks one by one. */
export async function batchRead(items: InboxItem[]): Promise<BatchSummary> {
  const targets = items.map(targetOf);
  try {
    let totalCount = 0;
    const allIds: number[] = [];
    for (let i = 0; i < targets.length; i += BATCH_CHUNK_SIZE) {
      const slice = targets.slice(i, i + BATCH_CHUNK_SIZE);
      const r = (await ConversationActions.batchMarkRead(slice)) as { changed?: number } | null;
      totalCount += typeof r?.changed === "number" ? r.changed : slice.length;
      allIds.push(...ids(r));
    }
    return { count: totalCount, ids: allIds };
  } catch (e) {
    if (!isUnavailable(e)) throw e;
  }
  for (const it of items) await Conversations.markRead(it.key);
  return { count: items.length, ids: [] };
}

export async function batchPin(items: InboxItem[], pinned: boolean): Promise<BatchSummary> {
  const targets = items.map(targetOf);
  let totalCount = 0;
  const allIds: number[] = [];
  for (let i = 0; i < targets.length; i += BATCH_CHUNK_SIZE) {
    const slice = targets.slice(i, i + BATCH_CHUNK_SIZE);
    const r = (await ConversationActions.batchSetPinned(slice, pinned)) as { updatedCount?: number } | null;
    totalCount += typeof r?.updatedCount === "number" ? r.updatedCount : slice.length;
    allIds.push(...ids(r));
  }
  return { count: totalCount, ids: allIds };
}

export type SharedKind = "media" | "file" | "link";

export interface SharedMediaItem {
  id: number | string;
  messageId?: number | null;
  kind?: string;
  url?: string | null;
  remoteUrl?: string | null;
  thumbnailUrl?: string | null;
  fileName?: string | null;
  sizeBytes?: number | null;
  mimeType?: string | null;
  localPath?: string | null;
  attachmentId?: number | null;
  title?: string | null;
  occurredAt?: string | null;
  mediaType?: string | null;
  senderDisplayName?: string | null;
}

export interface SharedMediaPage { kind: SharedKind; items: SharedMediaItem[]; total: number; hasMore: boolean; nextOffset: number }

/** One page of shared media, or `null` when the worker has no such op (the drawer then derives it from the timeline). */
export async function sharedMedia(req: { conversationIds: number[]; kind: SharedKind; limit?: number; offset?: number }): Promise<SharedMediaPage | null> {
  try {
    const r = (await ConversationActions.sharedMedia(req)) as Partial<SharedMediaPage> | null;
    const rawItems = Array.isArray(r?.items) ? (r!.items as unknown as Record<string, unknown>[]) : [];
    const baseOffset = req.offset ?? 0;
    const items: SharedMediaItem[] = rawItems.map((raw, idx) => {
      const attId = typeof raw.attachmentId === "number" ? raw.attachmentId : null;
      const msgId = typeof raw.messageId === "number" ? raw.messageId : null;
      const existingId = raw.id;
      const id =
        typeof existingId === "number" || (typeof existingId === "string" && existingId !== "")
          ? existingId
          : attId !== null
            ? attId
            : msgId !== null
              ? `${msgId}:${baseOffset + idx}`
              : `idx:${baseOffset + idx}`;
      const url =
        typeof raw.url === "string" && raw.url !== ""
          ? raw.url
          : typeof raw.remoteUrl === "string" && raw.remoteUrl !== ""
            ? raw.remoteUrl
            : null;
      return {
        ...(raw as Partial<SharedMediaItem>),
        id,
        attachmentId: attId,
        messageId: msgId,
        kind: typeof raw.kind === "string" && raw.kind !== "" ? raw.kind : req.kind,
        url,
        remoteUrl: typeof raw.remoteUrl === "string" && raw.remoteUrl !== "" ? raw.remoteUrl : url,
      };
    });
    return {
      kind: req.kind,
      items,
      total: typeof r?.total === "number" ? r.total : items.length,
      hasMore: r?.hasMore === true,
      nextOffset: typeof r?.nextOffset === "number" ? r.nextOffset : baseOffset + items.length,
    };
  } catch (e) {
    if (isUnavailable(e)) return null;
    throw e;
  }
}

const URL_RE = /https?:\/\/[^\s<>"')]+/giu;

/** Fallback: derive shared items from the messages already loaded (newest first). */
export function deriveSharedMedia(messages: readonly TimelineMessage[], kind: SharedKind): SharedMediaItem[] {
  const out: SharedMediaItem[] = [];
  for (const m of [...messages].reverse()) {
    if (m.status === "removed" || m.isRecalled === true || m.recalled === true) continue;
    if (kind === "link") {
      const text = m.textContent ?? "";
      for (const url of text.match(URL_RE) ?? []) out.push({ id: `${m.id}:${out.length}`, messageId: m.id, kind: "link", url, title: url, occurredAt: m.occurredAt });
      continue;
    }
    for (const a of (m.attachments ?? []) as ConversationAttachment[]) {
      const mt = (a.mimeType || a.mediaType || "").toLowerCase();
      const isMedia = mt.startsWith("image") || mt.startsWith("video") || mt === "photo" || mt === "image";
      if ((kind === "media") !== isMedia) continue;
      out.push({
        id: a.id,
        attachmentId: a.id,
        messageId: m.id,
        kind,
        url: a.remoteUrl ?? null,
        thumbnailUrl: a.thumbnailUrl ?? null,
        fileName: a.fileName ?? null,
        sizeBytes: a.sizeBytes ?? null,
        mimeType: a.mimeType ?? null,
        mediaType: a.mediaType ?? null,
        localPath: a.localPath ?? null,
        occurredAt: m.occurredAt,
      });
    }
  }
  return out;
}
