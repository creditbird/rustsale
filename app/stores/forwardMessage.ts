/**
 * RS #525: forward one message to several conversations.
 *
 * - A message that carries an image or a file goes out as media: for every target the media worker stages the ORIGINAL
 *   file into the target conversation (`ConversationNetwork.stageFromAttachment`, paths only, 0 image bytes in JS) and
 *   `ConversationActions.sendBatch` sends it (the message text, when there is one, rides first as a text part).
 * - Any other message keeps the channel's own forward op (`ConversationNetwork.forwardMessage`), which sends the text.
 *
 * One failing target never stops the others; the answer has the same shape the channel op gives.
 */
import { failure } from "./core";
import type { ConversationAttachment, TimelineMessage } from "./format";

export interface ForwardTargetResult {
  targetConversationId: number;
  status: string;
  errorMessage?: string | null;
}

export interface ForwardResult {
  clientOperationId: string;
  sourceMessageId: number;
  status: string;
  targets: ForwardTargetResult[];
}

/** What the forward needs from the core; the dialog hands the real namespaces, a test hands fakes. */
export interface ForwardDeps {
  forwardText: (args: Record<string, unknown>) => Promise<unknown>;
  stageFromAttachment: (conversationId: number, attachmentId: number) => Promise<unknown>;
  sendBatch: (args: Record<string, unknown>) => Promise<unknown>;
}

const FILE_KINDS = ["image", "file", "document", "video", "audio", "gif", "sticker"];

/** Rows of kind `text` / `link` are not files (#446). */
function isForwardableAttachment(a: ConversationAttachment): boolean {
  if (!(Number.isInteger(a.id) && a.id > 0)) return false;
  const row = (a.attachmentType ?? a.attachment_type ?? "").toLowerCase();
  if (row === "text" || row === "link") return false;
  const kind = (a.mediaType ?? "").toLowerCase();
  const mime = (a.mimeType ?? "").toLowerCase();
  if (FILE_KINDS.some((k) => kind.includes(k))) return true;
  return mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/") || mime.startsWith("application/");
}

/** The attachments a forward can carry as media (empty for a text message). */
export function forwardableAttachments(msg: Pick<TimelineMessage, "attachments">): ConversationAttachment[] {
  return (msg.attachments ?? []).filter(isForwardableAttachment);
}

function stagedIdOf(staged: unknown): string | null {
  if (staged === null || typeof staged !== "object") return null;
  const id = (staged as { stagedAttachmentId?: unknown }).stagedAttachmentId;
  return typeof id === "string" && id !== "" ? id : null;
}

async function forwardMediaTo(
  msg: TimelineMessage,
  attachments: ConversationAttachment[],
  target: number,
  opId: string,
  deps: ForwardDeps,
): Promise<ForwardTargetResult> {
  try {
    const parts: Record<string, unknown>[] = [];
    const batchId = `${opId}-c${target}`;
    const text = (msg.textContent ?? "").trim();
    if (text !== "") parts.push({ clientPartId: `${batchId}-p1`, type: "text", text: msg.textContent });
    for (const att of attachments) {
      const stagedAttachmentId = stagedIdOf(await deps.stageFromAttachment(target, att.id));
      if (stagedAttachmentId === null) {
        return { targetConversationId: target, status: "failed", errorMessage: failure({ code: "forward_media_unavailable" }).message };
      }
      parts.push({ clientPartId: `${batchId}-p${parts.length + 1}`, type: "attachment", stagedAttachmentId });
    }
    await deps.sendBatch({ conversationId: target, clientBatchId: batchId, parts });
    return { targetConversationId: target, status: "sent", errorMessage: null };
  } catch (e) {
    return { targetConversationId: target, status: "failed", errorMessage: failure(e).message };
  }
}

/** Forwards `msg` to every id in `targets`; sequential, so the media worker and the channel are never flooded. */
export async function forwardMessageTo(
  msg: TimelineMessage,
  targets: number[],
  opId: string,
  deps: ForwardDeps,
): Promise<ForwardResult | null> {
  const attachments = forwardableAttachments(msg);
  if (attachments.length === 0) {
    const res = (await deps.forwardText({
      clientOperationId: opId,
      sourceMessageId: msg.id,
      targetConversationIds: targets,
    })) as ForwardResult | null;
    return res;
  }
  const results: ForwardTargetResult[] = [];
  for (const target of targets) results.push(await forwardMediaTo(msg, attachments, target, opId, deps));
  const failed = results.filter((r) => r.status === "failed").length;
  return {
    clientOperationId: opId,
    sourceMessageId: msg.id,
    status: failed === 0 ? "sent" : failed === results.length ? "failed" : "partial",
    targets: results,
  };
}
