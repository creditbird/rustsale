/**
 * RS #443: the one safe "quét sâu thành viên" used by `GroupMembersModal` and `ConversationInfoDrawer`, on every channel.
 *
 * The scan answer is never the list: a Zalo community group that hides its members answered 2 of 13 and the old screen
 * replaced the 13 with them. Here the scan, the list that was already shown and the members re-read from the core are merged
 * (`mergeGroupMembers`), so the list never shrinks and keeps `lead_id`, `lead_name` and `categories`.
 */
import { ConversationNetwork } from "./coreBridge";
import { mergeGroupMembers, type GroupMemberDetail, type GroupMemberScanResult } from "./conversationAdv";

export interface GroupMemberScanOutcome {
  members: GroupMemberDetail[];
  /** The line under the toolbar; its number is the length of `members`. */
  summary: string;
  /** Shown as a warning banner; `null` when the list is complete. */
  warning: string | null;
  membershipComplete: boolean;
}

const INCOMPLETE_FALLBACK =
  "Danh sách thành viên có thể chưa đầy đủ vì nhóm hoặc kênh này không cho RSale đọc hết thành viên từ máy chủ.";

export async function scanGroupMembers(
  conversationId: number,
  channel: string,
  before: readonly GroupMemberDetail[],
): Promise<GroupMemberScanOutcome> {
  const ch = channel.trim();
  const res = (await ConversationNetwork.deepScanGroupMembers(
    conversationId,
    ch === "" ? undefined : ch,
  )) as GroupMemberScanResult | null;
  let reloaded: GroupMemberDetail[] | null = null;
  try {
    const rows = (await ConversationNetwork.groupMembers(conversationId)) as GroupMemberDetail[];
    reloaded = Array.isArray(rows) ? rows : null;
  } catch {
    reloaded = null; // the scan answer and the list on screen still merge
  }
  const scanned = res !== null && Array.isArray(res.members) ? res.members : [];
  const members = mergeGroupMembers(before, scanned, reloaded);
  const warningText = typeof res?.warning === "string" ? res.warning.trim() : "";
  const complete = res?.membership_complete !== false && warningText === "";
  const hydrated = res?.profile_hydrated_count ?? 0;
  return {
    members,
    summary: `Quét sâu hoàn tất: ${members.length} thành viên${hydrated > 0 ? ` (đã đồng bộ ${hydrated} hồ sơ)` : ""}.`,
    warning: complete ? null : warningText !== "" ? warningText : INCOMPLETE_FALLBACK,
    membershipComplete: complete,
  };
}
