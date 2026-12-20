/**
 * RS #479 PR B (QA B1 of PR #521): a newsletter row has no reply target, so the screen reads its timeline by the row's own
 * `conversationId` (`newsletterConversationId`), and the host twin never counts it as "waiting".
 */
import { expect, test } from "nsh/test";
import { isGroupConversation, newsletterConversationId, type InboxItem } from "./stores/conversationAdv";
import { inboxQuery } from "./stores/inboxFilter";
import { isDefaultInboxQuery, parseInboxQuery } from "./stores/inboxPage";
import { inboxCounts, isWaitingReply, type InboxRow } from "./stores/inboxPage";

const AT = "2026-12-13T10:30:00Z";
const item = (o: Partial<InboxItem>): InboxItem => ({ key: "conversation:7", replyTargets: [], ...o }) as InboxItem;

test("newsletterConversationId: the row's own conversation id for kind 'newsletter', null for everything else", () => {
  expect(newsletterConversationId(item({ kind: "newsletter", conversationId: 7 }))).toBe(7);
  expect(newsletterConversationId(item({ kind: "newsletter", conversationId: null }))).toBe(null);
  expect(newsletterConversationId(item({ kind: "newsletter", conversationId: 0 }))).toBe(null);
  expect(newsletterConversationId(item({ kind: "group", conversationId: 7 }))).toBe(null);
  expect(newsletterConversationId(item({ kind: "customer", conversationId: 7 }))).toBe(null);
  expect(newsletterConversationId(null)).toBe(null);
});

test("a newsletter with unread messages is unread but not waiting, in isWaitingReply and in the host counts", () => {
  const nl = { key: "conversation:7", kind: "newsletter", unreadCount: 3, lastMessageAt: AT, replyTargets: [], channels: [{ channel: "whatsapp", unreadCount: 3, messageCount: 3 }] } as unknown as InboxRow;
  const grp = { ...nl, key: "conversation:8", kind: "group" } as unknown as InboxRow;
  expect(isWaitingReply(nl)).toBe(false);
  expect(isWaitingReply(grp)).toBe(true);
  const c = inboxCounts([nl, grp]);
  expect(c.unread).toBe(2);
  expect(c.waiting).toBe(1);
});

// ---- RS #522 ----

test("#522 a newsletter is a group-like chat (avatar and isGroupConversation), a customer is not", () => {
  expect(isGroupConversation(item({ kind: "newsletter", conversationId: 7 }))).toBe(true);
  expect(isGroupConversation(item({ kind: "group", conversationId: 7 }))).toBe(true);
  expect(isGroupConversation(item({ kind: "customer", conversationId: 7 }))).toBe(false);
  expect(isGroupConversation(null)).toBe(false);
});

test("#522 the 'Lưu trữ' tab asks for archived conversations only; it is never the default query", () => {
  const q = inboxQuery("archived", [], "");
  expect(q.archived).toBe(true);
  expect(inboxQuery("all", [], "").archived).toBeUndefined();
  expect(inboxQuery("unread", [], "").archived).toBeUndefined();
  const parsed = parseInboxQuery({ archived: true });
  expect(parsed.archived).toBe(true);
  expect(isDefaultInboxQuery(parsed)).toBe(false);
  expect(isDefaultInboxQuery(parseInboxQuery({}))).toBe(true);
  expect(parseInboxQuery({}).archived).toBe(false);
  expect(() => parseInboxQuery({ archived: "yes" })).toThrow();
});
