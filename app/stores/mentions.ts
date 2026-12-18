import type { GroupMemberDetail } from "./conversationAdv";

/**
 * `@mention` helpers for group conversations. Positions are UTF-16 code units (JS string indices), the same
 * unit the Rust core validates (`conversation/mentions.rs`), so `indexOf` results go on the wire as they are.
 */

/** Wire shape of `ConversationMentionInput` (camelCase, from `rustsale-core`). */
export interface MentionInput {
  pos: number;
  len: number;
  /** `null` for `@All` (`isAll: true`). */
  targetIdentityId: number | null;
  isAll: boolean;
}

/** A received `ConversationMention` (supports both camelCase and snake_case wire shapes). */
export interface MessageMention {
  pos: number;
  len: number;
  identityId?: number | null;
  targetIdentityId?: number | null;
  identity_id?: number | null;
  externalId?: string | null;
  external_id?: string | null;
  uid?: string | null;
  displayName?: string | null;
  display_name?: string | null;
  isAll?: boolean;
  is_all?: boolean;
}

export interface MentionQuery {
  /** Index of the `@` that opens the token. */
  start: number;
  /** Text typed after the `@`. */
  query: string;
}

/**
 * The `@All` entry of the suggestion list (Zalo groups only). It is not a member: `participant_role: "all"`
 * marks it, and it goes on the wire as `{ targetIdentityId: null, isAll: true }`.
 */
export const ALL_MEMBER: GroupMemberDetail = {
  identity_id: null,
  external_id: "all",
  display_name: "All",
  avatar_url: null,
  participant_role: "all",
  lead_id: null,
  lead_name: null,
  categories: [],
};

export const isAllMember = (m: GroupMemberDetail): boolean => m.participant_role === "all" && m.identity_id === null;

/** The core accepts at most 20 mentions per text part. */
export const MAX_MENTIONS = 20;

/** The `@token` at the end of the draft, when its `@` starts the draft or follows whitespace. */
export function activeMentionQuery(draft: string): MentionQuery | null {
  const at = draft.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(draft[at - 1])) return null;
  const query = draft.slice(at + 1);
  // A trailing space ends the token (picking a name appends one), and names do not span lines.
  if (/[\n\r]/.test(query) || /\s$/.test(query) || query.length > 40) return null;
  return { start: at, query };
}

/**
 * Members that can be mentioned (they need an identity id) and match the query, best matches first.
 * `allowAll` (Zalo groups) puts `@All` first while the typed text is a prefix of "all".
 */
export function suggestMembers(members: GroupMemberDetail[], query: string, limit = 6, allowAll = false): GroupMemberDetail[] {
  const q = query.trim().toLowerCase();
  const out: GroupMemberDetail[] = [];
  const seen = new Set<number>();
  for (const m of members) {
    if (m.identity_id === null || seen.has(m.identity_id)) continue;
    const name = m.display_name.trim();
    if (name === "") continue;
    if (q !== "" && !name.toLowerCase().includes(q)) continue;
    seen.add(m.identity_id);
    out.push(m);
  }
  out.sort((a, b) => Number(b.display_name.toLowerCase().startsWith(q)) - Number(a.display_name.toLowerCase().startsWith(q)));
  const list = allowAll && "all".startsWith(q) ? [ALL_MEMBER, ...out] : out;
  return list.slice(0, limit);
}

/** Replace the `@query` token with `@Name ` so the draft carries the visible mention. */
export function applyMention(draft: string, token: MentionQuery, member: GroupMemberDetail): string {
  return `${draft.slice(0, token.start)}@${member.display_name.trim()} `;
}

/**
 * The mention ranges to send for `text`: every `@Name` of a picked member that is still in the text.
 * Sorted, non overlapping and capped, as the core requires; a name edited after picking is simply not sent.
 */
export function mentionsFor(text: string, picked: GroupMemberDetail[], opts: { allowAll?: boolean } = {}): MentionInput[] {
  const found: MentionInput[] = [];
  for (const m of picked) {
    const all = isAllMember(m);
    if (all && opts.allowAll !== true) continue;
    if (!all && m.identity_id === null) continue;
    const needle = `@${m.display_name.trim()}`;
    if (needle.length < 2) continue;
    let from = 0;
    for (;;) {
      const pos = text.indexOf(needle, from);
      if (pos < 0) break;
      const end = pos + needle.length;
      const after = text[end];
      if ((pos === 0 || /\s/.test(text[pos - 1])) && (after === undefined || !/[\p{L}\p{N}_]/u.test(after))) {
        found.push({ pos, len: needle.length, targetIdentityId: all ? null : m.identity_id, isAll: all });
      }
      from = end;
    }
  }
  // At the same position the longer name wins ("@Lê An Bình" over "@Lê An").
  found.sort((a, b) => a.pos - b.pos || b.len - a.len);
  const out: MentionInput[] = [];
  let last = 0;
  for (const f of found) {
    if (f.pos < last || out.length >= MAX_MENTIONS) continue;
    out.push(f);
    last = f.pos + f.len;
  }
  return out;
}

export interface MentionSegment {
  text: string;
  mention: boolean;
  identityId?: number | null;
  externalId?: string | null;
  displayName?: string | null;
  isAll?: boolean;
}

function normalizeIdentityId(m: MessageMention): number | null {
  const raw = m.identityId ?? m.targetIdentityId ?? m.identity_id;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function normalizeOptionalString(...values: Array<string | null | undefined>): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

/** Split `text` into plain and mention parts; ranges outside the text or overlapping are ignored. */
export function mentionSegments(text: string, mentions: MessageMention[] | null | undefined): MentionSegment[] {
  if (!mentions || mentions.length === 0) return [{ text, mention: false }];
  const sorted = [...mentions]
    .filter((m) => Number.isInteger(m.pos) && Number.isInteger(m.len) && m.pos >= 0 && m.len > 0 && m.pos + m.len <= text.length)
    .sort((a, b) => a.pos - b.pos || b.len - a.len);
  const out: MentionSegment[] = [];
  let at = 0;
  for (const m of sorted) {
    if (m.pos < at) continue;
    if (m.pos > at) out.push({ text: text.slice(at, m.pos), mention: false });
    out.push({
      text: text.slice(m.pos, m.pos + m.len),
      mention: true,
      identityId: normalizeIdentityId(m),
      externalId: normalizeOptionalString(m.externalId, m.external_id, m.uid),
      displayName: normalizeOptionalString(m.displayName, m.display_name),
      isAll: Boolean(m.isAll ?? m.is_all ?? false),
    });
    at = m.pos + m.len;
  }
  if (at < text.length) out.push({ text: text.slice(at), mention: false });
  return out.length > 0 ? out : [{ text, mention: false }];
}

function asMentionList(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function numberOrNull(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

/** Normalises one wire mention (`{pos,len,targetIdentityId,isAll}`, `{uid,pos,len,type}` or `{externalId,displayName,...}`). */
function normalizeWireMention(raw: unknown): MessageMention | null {
  if (typeof raw !== "object" || raw === null) return null;
  const m = raw as Record<string, unknown>;
  const pos = numberOrNull(m.pos);
  const len = numberOrNull(m.len);
  if (pos === null || len === null) return null;
  const uidRaw = m.uid ?? m.externalId ?? m.external_id;
  const uid = typeof uidRaw === "string" || typeof uidRaw === "number" ? String(uidRaw).trim() : "";
  const isAll =
    m.isAll === true || m.is_all === true || m.type === 1 || m.type === "1" || uid === "-1";
  const identity = numberOrNull(m.identityId ?? m.targetIdentityId ?? m.identity_id);
  const display = m.displayName ?? m.display_name;
  return {
    pos,
    len,
    identityId: isAll ? null : identity,
    externalId: isAll || uid === "" ? null : uid,
    displayName: typeof display === "string" && display.trim() !== "" ? display.trim() : null,
    isAll,
  };
}

/**
 * Mentions of a timeline row for every channel: `row.mentions` first, then `row.content.mentions` (the content may
 * be a JSON string, as the Zalo ingest stores it). Both wire shapes are normalised; `type === 1` or `uid === "-1"` means `@All`.
 */
export function extractMessageMentions(row: { mentions?: unknown; content?: unknown } | null | undefined): MessageMention[] {
  if (!row) return [];
  let list = asMentionList(row.mentions);
  if (list.length === 0) {
    let content: unknown = row.content;
    if (typeof content === "string" && content.trim().startsWith("{")) {
      try {
        content = JSON.parse(content);
      } catch {
        content = null;
      }
    }
    if (typeof content === "object" && content !== null) list = asMentionList((content as Record<string, unknown>).mentions);
  }
  const out: MessageMention[] = [];
  for (const raw of list) {
    const m = normalizeWireMention(raw);
    if (m) out.push(m);
  }
  return out;
}
