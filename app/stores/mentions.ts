import type { GroupMemberDetail } from "./conversationAdv";

/**
 * `@mention` helpers for group conversations. Positions are UTF-16 code units (JS string indices), the same
 * unit the Rust core validates (`conversation/mentions.rs`), so `indexOf` results go on the wire as they are.
 */

/** Wire shape of `ConversationMentionInput` (camelCase, from `rustsale-core`). */
export interface MentionInput {
  pos: number;
  len: number;
  targetIdentityId: number;
  isAll: boolean;
}

/** A received `ConversationMention` (only the fields the bubble needs). */
export interface MessageMention {
  pos: number;
  len: number;
  displayName?: string | null;
  isAll?: boolean;
}

export interface MentionQuery {
  /** Index of the `@` that opens the token. */
  start: number;
  /** Text typed after the `@`. */
  query: string;
}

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

/** Members that can be mentioned (they need an identity id) and match the query, best matches first. */
export function suggestMembers(members: GroupMemberDetail[], query: string, limit = 6): GroupMemberDetail[] {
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
  return out.slice(0, limit);
}

/** Replace the `@query` token with `@Name ` so the draft carries the visible mention. */
export function applyMention(draft: string, token: MentionQuery, member: GroupMemberDetail): string {
  return `${draft.slice(0, token.start)}@${member.display_name.trim()} `;
}

/**
 * The mention ranges to send for `text`: every `@Name` of a picked member that is still in the text.
 * Sorted, non overlapping and capped, as the core requires; a name edited after picking is simply not sent.
 */
export function mentionsFor(text: string, picked: GroupMemberDetail[]): MentionInput[] {
  const found: MentionInput[] = [];
  for (const m of picked) {
    if (m.identity_id === null) continue;
    const needle = `@${m.display_name.trim()}`;
    if (needle.length < 2) continue;
    let from = 0;
    for (;;) {
      const pos = text.indexOf(needle, from);
      if (pos < 0) break;
      const end = pos + needle.length;
      const after = text[end];
      if ((pos === 0 || /\s/.test(text[pos - 1])) && (after === undefined || !/[\p{L}\p{N}_]/u.test(after))) {
        found.push({ pos, len: needle.length, targetIdentityId: m.identity_id, isAll: false });
      }
      from = end;
    }
  }
  found.sort((a, b) => a.pos - b.pos);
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
}

/** Split `text` into plain and mention parts; ranges outside the text or overlapping are ignored. */
export function mentionSegments(text: string, mentions: MessageMention[] | null | undefined): MentionSegment[] {
  if (!mentions || mentions.length === 0) return [{ text, mention: false }];
  const sorted = [...mentions]
    .filter((m) => Number.isInteger(m.pos) && Number.isInteger(m.len) && m.pos >= 0 && m.len > 0 && m.pos + m.len <= text.length)
    .sort((a, b) => a.pos - b.pos);
  const out: MentionSegment[] = [];
  let at = 0;
  for (const m of sorted) {
    if (m.pos < at) continue;
    if (m.pos > at) out.push({ text: text.slice(at, m.pos), mention: false });
    out.push({ text: text.slice(m.pos, m.pos + m.len), mention: true });
    at = m.pos + m.len;
  }
  if (at < text.length) out.push({ text: text.slice(at), mention: false });
  return out.length > 0 ? out : [{ text, mention: false }];
}
