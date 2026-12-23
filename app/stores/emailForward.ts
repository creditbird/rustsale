/**
 * RS #609: Pure TypeScript email-forwarding logic (0 DOM / 0 NSH runtime dependencies).
 *
 * Implements:
 * - Header CR/LF/NUL injection guard (`hasEmailHeaderControlChars`).
 * - Form validation (`validateForwardEmailForm`).
 * - Recipient suggestions deduplicated across existing Email inbox conversations & Leads (`collectEmailRecipientSuggestions`).
 * - Forwardable email attachment filter combining inline-CID filtering (`filterEmailAttachments`) and file-row rules (`forwardableEmailAttachments`).
 * - Backend contract execution (`executeForwardEmail`):
 *   - 0 attachments: single `startDirect` call with `initialMessage`, `text`, `disableThreading: true`.
 *   - 1..16 attachments: `startDirect` without `initialMessage`/`text` -> sequential `stageFromAttachment` (with best-effort `discardStagedAttachment` rollback on any failure) -> `sendMessage` with `stagedAttachmentIds` (and `stagedAttachmentId` when length === 1) + `disableThreading: true`.
 */
import { normalizeChannel } from "./channelRegistry";
import { failure } from "./core";
import { isEmailThreadConversation, type InboxItem } from "./conversationAdv";
import { isValidEmailAddress, validateCcList, type EmailMessageMeta } from "./emailAccounts";
import { filterEmailAttachments } from "./emailReader";
import type { ConversationAttachment, TimelineMessage } from "./format";
import type { DirectChatAccount, Parsed } from "./inboxFilter";

export const MAX_FORWARD_EMAIL_ATTACHMENTS = 16;
export const DEFAULT_RECIPIENT_SUGGESTION_LIMIT = 8;

const EMAIL_HEADER_CONTROL_RE = /[\r\n\0]/u;
const FILE_KINDS = ["image", "file", "document", "video", "audio", "gif", "sticker"];

/** Returns `true` when `raw` contains CR, LF, or NUL bytes that could inject SMTP headers. */
export function hasEmailHeaderControlChars(raw: string): boolean {
  return EMAIL_HEADER_CONTROL_RE.test(raw);
}

export interface ForwardEmailFormInput {
  account: DirectChatAccount | null;
  to: string;
  displayName?: string | null;
  cc?: string | null;
  subject?: string | null;
  body: string;
  attachmentIds?: readonly number[];
}

export interface ValidatedForwardEmailForm {
  channelAccountId: number;
  to: string;
  displayName?: string;
  cc?: string;
  subject: string;
  body: string;
  attachmentIds: number[];
}

/** Validates all fields of the Email Forward dialog before any RPC is invoked. */
export function validateForwardEmailForm(input: ForwardEmailFormInput): Parsed<ValidatedForwardEmailForm> {
  const account = input.account;
  if (
    account === null ||
    !Number.isInteger(account.id) ||
    account.id <= 0 ||
    normalizeChannel(account.channel) !== "email"
  ) {
    return { ok: false, error: "Chọn tài khoản email hợp lệ để gửi." };
  }

  const rawTo = typeof input.to === "string" ? input.to : "";
  if (hasEmailHeaderControlChars(rawTo)) {
    return { ok: false, error: "Địa chỉ email người nhận không được chứa ký tự xuống dòng hoặc ký tự điều khiển." };
  }
  const to = rawTo.trim();
  if (to === "") {
    return { ok: false, error: "Nhập địa chỉ email người nhận." };
  }
  if (!isValidEmailAddress(to)) {
    return { ok: false, error: "Địa chỉ email người nhận chưa đúng định dạng." };
  }

  const rawDisplayName = typeof input.displayName === "string" ? input.displayName : "";
  if (rawDisplayName !== "" && hasEmailHeaderControlChars(rawDisplayName)) {
    return { ok: false, error: "Tên hiển thị người nhận không được chứa ký tự xuống dòng hoặc ký tự điều khiển." };
  }
  const displayName = rawDisplayName.trim();

  const rawCc = typeof input.cc === "string" ? input.cc : "";
  if (rawCc !== "" && hasEmailHeaderControlChars(rawCc)) {
    return { ok: false, error: "Địa chỉ email CC không được chứa ký tự xuống dòng hoặc ký tự điều khiển." };
  }
  const cc = rawCc.trim();
  if (cc !== "") {
    const ccErr = validateCcList(cc);
    if (ccErr !== null) return { ok: false, error: ccErr };
  }

  const rawSubject = typeof input.subject === "string" ? input.subject : "";
  if (rawSubject !== "" && hasEmailHeaderControlChars(rawSubject)) {
    return { ok: false, error: "Tiêu đề email không được chứa ký tự xuống dòng hoặc ký tự điều khiển." };
  }
  const subject = rawSubject.trim();

  const attachmentIds: number[] = [];
  const seenAtts = new Set<number>();
  for (const id of input.attachmentIds ?? []) {
    if (Number.isInteger(id) && id > 0 && !seenAtts.has(id)) {
      seenAtts.add(id);
      attachmentIds.push(id);
    }
  }
  if (attachmentIds.length > MAX_FORWARD_EMAIL_ATTACHMENTS) {
    return { ok: false, error: `Email chuyển tiếp hỗ trợ tối đa ${MAX_FORWARD_EMAIL_ATTACHMENTS} tệp đính kèm.` };
  }

  const body = typeof input.body === "string" ? input.body.trim() : "";
  if (body === "" && attachmentIds.length === 0) {
    return { ok: false, error: "Nhập nội dung email hoặc giữ ít nhất 1 tệp đính kèm." };
  }

  const value: ValidatedForwardEmailForm = {
    channelAccountId: account.id,
    to,
    subject,
    body,
    attachmentIds,
  };
  if (displayName !== "") value.displayName = displayName;
  if (cc !== "") value.cc = cc;
  return { ok: true, value };
}

export interface ForwardLeadCandidate {
  id?: number;
  name?: string | null;
  company?: string | null;
  email?: string | null;
}

export interface EmailRecipientSuggestion {
  email: string;
  displayName: string;
  subtitle: string;
  source: "inbox" | "lead";
}

function extractValidBareEmail(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  if (hasEmailHeaderControlChars(raw)) return null;
  let candidate = raw.trim();
  if (candidate === "") return null;
  const angle = /<([^<>]+)>/u.exec(candidate);
  if (angle) candidate = angle[1]!.trim();
  if (/^(?:email:|mailto:)/iu.test(candidate)) {
    candidate = candidate.replace(/^(?:email:|mailto:)/iu, "").trim();
  }
  return isValidEmailAddress(candidate) ? candidate : null;
}

/**
 * Collects and deduplicates (by lowercase email) recipient suggestions from:
 * (a) existing Email inbox conversations (`participants[].externalId` or `title`), and
 * (b) Leads (`email`, with `name` / `company`).
 * Filters case-insensitively by `query` across email, displayName, and subtitle, capped at `limit`.
 */
export function collectEmailRecipientSuggestions(
  inboxItems: readonly InboxItem[],
  leads: readonly ForwardLeadCandidate[],
  query: string,
  excludeEmails: readonly string[] = [],
  limit: number = DEFAULT_RECIPIENT_SUGGESTION_LIMIT,
): EmailRecipientSuggestion[] {
  const excluded = new Set<string>();
  for (const raw of excludeEmails) {
    const addr = extractValidBareEmail(raw);
    if (addr !== null) excluded.add(addr.toLowerCase());
  }

  const byEmail = new Map<string, EmailRecipientSuggestion>();
  const addCandidate = (
    rawEmail: string | null | undefined,
    rawName: string | null | undefined,
    subtitle: string,
    source: "inbox" | "lead",
  ) => {
    const email = extractValidBareEmail(rawEmail);
    if (email === null) return;
    const key = email.toLowerCase();
    if (excluded.has(key)) return;
    const name = (rawName ?? "").trim();
    const cleanName = name !== "" && name.toLowerCase() !== key ? name : "";
    const existing = byEmail.get(key);
    if (!existing) {
      byEmail.set(key, {
        email,
        displayName: cleanName,
        subtitle,
        source,
      });
      return;
    }
    if (existing.displayName === "" && cleanName !== "") {
      existing.displayName = cleanName;
    }
    if ((existing.subtitle === "" || existing.subtitle === "Hội thoại Email") && subtitle !== "" && subtitle !== "Hội thoại Email") {
      existing.subtitle = subtitle;
    }
  };

  for (const item of inboxItems) {
    const hasChannelInfo = (item.channels?.length ?? 0) > 0 || (item.replyTargets?.length ?? 0) > 0;
    if (hasChannelInfo && !isEmailThreadConversation(item)) continue;
    const itemTitle = (item.title ?? "").trim();
    let addedFromParticipant = false;
    for (const p of item.participants ?? []) {
      const addr = extractValidBareEmail(p.externalId);
      if (addr !== null) {
        const pName = (p.displayName ?? "").trim() || itemTitle;
        addCandidate(addr, pName, "Hội thoại Email", "inbox");
        addedFromParticipant = true;
      }
    }
    if (!addedFromParticipant) {
      const titleAddr = extractValidBareEmail(itemTitle);
      if (titleAddr !== null) {
        addCandidate(titleAddr, "", "Hội thoại Email", "inbox");
      }
    }
  }

  for (const lead of leads) {
    const addr = extractValidBareEmail(lead.email);
    if (addr === null) continue;
    const company = (lead.company ?? "").trim();
    addCandidate(addr, lead.name, company || "Khách hàng", "lead");
  }

  const q = query.trim().toLowerCase();
  const out: EmailRecipientSuggestion[] = [];
  for (const entry of byEmail.values()) {
    if (
      q === "" ||
      entry.email.toLowerCase().includes(q) ||
      entry.displayName.toLowerCase().includes(q) ||
      entry.subtitle.toLowerCase().includes(q)
    ) {
      out.push(entry);
      if (out.length >= limit) break;
    }
  }
  return out;
}

function isForwardableEmailFileRow(a: ConversationAttachment): boolean {
  if (!(Number.isInteger(a.id) && a.id > 0)) return false;
  const rowType = (a.attachmentType ?? a.attachment_type ?? "").trim().toLowerCase();
  if (rowType === "text" || rowType === "link") return false;
  const kind = (a.mediaType ?? "").trim().toLowerCase();
  if (kind === "text" || kind === "link") return false;
  if (FILE_KINDS.some((k) => kind.includes(k))) return true;
  const mime = (a.mimeType ?? "").trim().toLowerCase();
  if (
    mime.startsWith("image/") ||
    mime.startsWith("video/") ||
    mime.startsWith("audio/") ||
    mime.startsWith("application/") ||
    mime === "text/csv" ||
    mime === "text/calendar"
  ) {
    return true;
  }
  return (a.fileName ?? "").trim() !== "";
}

/**
 * Combines inline-CID filtering (`filterEmailAttachments`) with forwardable-file rules
 * (`id > 0`, non-`text`/`link` rows).
 */
export function forwardableEmailAttachments(
  msg: Pick<TimelineMessage, "attachments"> | null | undefined,
  meta?: Pick<EmailMessageMeta, "cidMap"> | null,
): ConversationAttachment[] {
  if (!msg) return [];
  return filterEmailAttachments(msg.attachments, meta?.cidMap).filter(isForwardableEmailFileRow);
}

export interface ExecuteForwardEmailDeps {
  startDirect: (args: Record<string, unknown>) => Promise<unknown>;
  stageFromAttachment: (conversationId: number, attachmentId: number) => Promise<unknown>;
  discardStagedAttachment: (stagedAttachmentId: string) => Promise<unknown>;
  sendMessage: (args: Record<string, unknown>) => Promise<unknown>;
}

export interface ExecuteForwardEmailResult {
  conversationId: number;
  messageId: number | null;
  channelAccountId: number;
  status: string;
  stagedAttachmentIds: string[];
}

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function extractConversationId(raw: unknown): number {
  const r = asObj(raw);
  const v = r.conversationId ?? r.conversation_id;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;
}

function extractMessageId(raw: unknown): number | null {
  const r = asObj(raw);
  const v = r.messageId ?? r.message_id ?? r.id;
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

function extractStagedAttachmentId(raw: unknown): string | null {
  const r = asObj(raw);
  const id = r.stagedAttachmentId ?? r.staged_attachment_id;
  return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
}

async function rollbackStagedAttachments(
  stagedIds: readonly string[],
  discard: ExecuteForwardEmailDeps["discardStagedAttachment"],
): Promise<void> {
  for (const id of stagedIds) {
    try {
      await discard(id);
    } catch {
      // Best-effort cleanup; never hide the primary staging error.
    }
  }
}

/**
 * Executes the RS #609 Email Forward contract:
 * - 0 attachments: 1 RPC `startDirect` with `initialMessage`/`text` + `disableThreading: true`.
 * - 1..16 attachments: `startDirect` (without `initialMessage`/`text`) -> sequential `stageFromAttachment`
 *   (rollback via `discardStagedAttachment` on any failure, NEVER sending a partial email) -> `sendMessage`
 *   with `stagedAttachmentIds` (+ `stagedAttachmentId` for single attachment) and `disableThreading: true`.
 */
export async function executeForwardEmail(
  params: ValidatedForwardEmailForm,
  deps: ExecuteForwardEmailDeps,
): Promise<ExecuteForwardEmailResult> {
  const baseDirect: Record<string, unknown> = {
    channelAccountId: params.channelAccountId,
    channel: "email",
    phoneOrExternalId: params.to,
    target: params.to,
    ...(params.displayName ? { displayName: params.displayName } : {}),
    subject: params.subject,
    ...(params.cc ? { cc: params.cc } : {}),
    disableThreading: true,
  };

  if (params.attachmentIds.length === 0) {
    const res = await deps.startDirect({
      ...baseDirect,
      initialMessage: params.body,
      text: params.body,
    });
    const conversationId = extractConversationId(res);
    if (conversationId <= 0) {
      throw new Error("Không nhận được mã hội thoại mới sau khi chuyển tiếp email.");
    }
    const r = asObj(res);
    return {
      conversationId,
      messageId: extractMessageId(res),
      channelAccountId:
        typeof r.channelAccountId === "number" && r.channelAccountId > 0
          ? r.channelAccountId
          : params.channelAccountId,
      status: typeof r.status === "string" && r.status !== "" ? r.status : "queued",
      stagedAttachmentIds: [],
    };
  }

  // Step 1: create/open target conversation WITHOUT sending an empty message
  const created = await deps.startDirect(baseDirect);
  const conversationId = extractConversationId(created);
  if (conversationId <= 0) {
    throw new Error("Không tạo được hội thoại email đích để đính kèm tệp.");
  }

  // Step 2: stage each selected original attachment sequentially; rollback on any error
  const stagedAttachmentIds: string[] = [];
  for (const attId of params.attachmentIds) {
    let staged: unknown;
    try {
      staged = await deps.stageFromAttachment(conversationId, attId);
    } catch (err) {
      await rollbackStagedAttachments(stagedAttachmentIds, deps.discardStagedAttachment);
      const reason = failure(err).message;
      throw new Error(`Không thể chuẩn bị tệp đính kèm #${attId}: ${reason} Thư chưa được gửi.`);
    }
    const stagedId = extractStagedAttachmentId(staged);
    if (stagedId === null) {
      await rollbackStagedAttachments(stagedAttachmentIds, deps.discardStagedAttachment);
      throw new Error(
        `Không lấy được tệp đính kèm gốc #${attId} (${failure({ code: "forward_media_unavailable" }).message}). Thư chưa được gửi.`,
      );
    }
    stagedAttachmentIds.push(stagedId);
  }

  // Step 3: send 1 multipart/mixed email carrying all staged attachments with disableThreading: true
  const sendArgs: Record<string, unknown> = {
    conversationId,
    channelAccountId: params.channelAccountId,
    channel: "email",
    text: params.body,
    subject: params.subject,
    ...(params.cc ? { cc: params.cc } : {}),
    stagedAttachmentIds,
    ...(stagedAttachmentIds.length === 1 ? { stagedAttachmentId: stagedAttachmentIds[0] } : {}),
    disableThreading: true,
  };
  const sent = await deps.sendMessage(sendArgs);
  const sr = asObj(sent);
  return {
    conversationId,
    messageId: extractMessageId(sent),
    channelAccountId: params.channelAccountId,
    status: typeof sr.status === "string" && sr.status !== "" ? sr.status : "queued",
    stagedAttachmentIds,
  };
}
