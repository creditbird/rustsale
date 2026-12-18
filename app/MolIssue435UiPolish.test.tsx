// RS #435 Track 3 (UI polish): (1) Zalo's extended reaction tokens (`/-rose`, ...) show a clean emoji and unknown ones fall back
// to their raw text; (2) a burst of `conversation-invalidated` collapses into leading + trailing timeline reloads that never
// lose the last event, never write into another conversation and leave no timer behind.
import { expect, test } from "nsh/test";
import {
  QUICK_REACTIONS,
  ZALO_EXTENDED_REACTION_EMOJI,
  normalizeReactionEmoji,
  reactionIconToCode,
} from "./stores/conversationAdv";
import { createRefreshCoalescer } from "./stores/refreshCoalescer";
import { createArea5Rig, openMolArea5 } from "./test/area5Rig";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- 1. Reaction token map ----

test("RS #435 reactions: /-rose and the extended Zalo tokens show their emoji, the seven quick reactions are unchanged", () => {
  expect(normalizeReactionEmoji("/-rose")).toBe("🌹");
  expect(normalizeReactionEmoji(" /-ROSE ")).toBe("🌹");
  expect(normalizeReactionEmoji("/-break")).toBe("💔");
  expect(normalizeReactionEmoji("/-beer")).toBe("🍺");
  expect(normalizeReactionEmoji("/-ok")).toBe("👌");
  expect(normalizeReactionEmoji("/-v")).toBe("✌️");
  expect(normalizeReactionEmoji("/-weak")).toBe("👎");
  expect(normalizeReactionEmoji(":-*")).toBe("😘");
  expect(normalizeReactionEmoji("_()_")).toBe("🙏");
  // Every table entry resolves to itself non-empty, and no extended token hijacks one of the seven quick reactions.
  for (const [token, emoji] of Object.entries(ZALO_EXTENDED_REACTION_EMOJI)) {
    expect(token).toBe(token.toLowerCase());
    expect(emoji === "").toBe(false);
    expect(normalizeReactionEmoji(token)).toBe(emoji);
  }
  const base: Array<[string, string]> = [
    ["/-strong", "👍"], ["/-heart", "❤️"], [":>", "😂"], [":o", "😮"], [":-((", "😢"], [":-h", "😡"], ["/-thanks", "🙏"],
  ];
  for (const [token, emoji] of base) expect(normalizeReactionEmoji(token)).toBe(emoji);
  for (const q of QUICK_REACTIONS) {
    expect(normalizeReactionEmoji(q.code)).toBe(q.emoji);
    expect(reactionIconToCode(q.emoji)).toBe(q.code);
  }
});

test("RS #435 reactions: an unknown or odd token falls back to its raw text and extended tokens round-trip as sent", () => {
  expect(normalizeReactionEmoji("/-zzz-unknown")).toBe("/-zzz-unknown");
  expect(normalizeReactionEmoji("  ")).toBe("");
  expect(normalizeReactionEmoji("🧿")).toBe("🧿");
  // Display only: the code sent back to the channel stays the token Zalo used, never one of the seven.
  expect(reactionIconToCode("/-rose")).toBe("/-rose");
  expect(reactionIconToCode("/-zzz-unknown")).toBe("/-zzz-unknown");
  expect(reactionIconToCode("/-strong")).toBe("like");
  expect(reactionIconToCode("/-thanks")).toBe("thanks");
});

// ---- 2. Coalescer ----

test("RS #435 coalescer: first request runs at once, a burst collapses into one trailing run of the LAST request", async () => {
  const c = createRefreshCoalescer(30);
  const seen: string[] = [];
  c.request(() => seen.push("lead"));
  expect(seen).toEqual(["lead"]);
  for (let i = 0; i < 50; i += 1) c.request(() => seen.push(`b${i}`));
  expect(seen).toEqual(["lead"]);
  await pause(80);
  expect(seen).toEqual(["lead", "b49"]);
  // A quiet window closed it: the next request is leading again.
  await pause(60);
  c.request(() => seen.push("again"));
  expect(seen).toEqual(["lead", "b49", "again"]);
  c.cancel();
});

test("RS #435 coalescer: a continuous stream costs one run per window and the window closes when it goes quiet", async () => {
  const c = createRefreshCoalescer(25);
  let runs = 0;
  const started = Date.now();
  while (Date.now() - started < 120) {
    c.request(() => { runs += 1; });
    await pause(2);
  }
  const during = runs;
  expect(during).toBeLessThanOrEqual(7);
  expect(during).toBeGreaterThanOrEqual(2);
  await pause(120);
  const settled = runs;
  expect(settled).toBeLessThanOrEqual(during + 1);
  await pause(80);
  expect(runs).toBe(settled);
  c.cancel();
});

test("RS #435 coalescer: cancel drops the pending run and closes the window (no stale write, no timer left)", async () => {
  const c = createRefreshCoalescer(20);
  const seen: string[] = [];
  c.request(() => seen.push("lead"));
  c.request(() => seen.push("pending"));
  c.cancel();
  await pause(60);
  expect(seen).toEqual(["lead"]);
  // After cancel the next request is leading at once (a new conversation never waits for the old window).
  c.request(() => seen.push("new"));
  expect(seen).toEqual(["lead", "new"]);
  c.cancel();
  await pause(50);
  expect(seen).toEqual(["lead", "new"]);
});

// ---- 3. ConversationScreen wiring ----

function seedTwoLeads(rig: ReturnType<typeof createArea5Rig>) {
  const lead = (id: number, conv: number, title: string) => ({
    key: `lead:${id}`,
    kind: "customer",
    leadId: id,
    title,
    lastMessagePreview: "Tin đầu",
    lastMessageAt: "2026-12-13T10:00:00Z",
    unreadCount: 0,
    channels: [{ channel: "zalo", messageCount: 1, unreadCount: 0 }],
    replyTargets: [{ conversationId: conv, channelAccountId: 1, channel: "zalo", conversationKind: "direct" }],
  });
  rig.inboxRows = [lead(10, 701, "Nguyễn Một"), lead(11, 702, "Trần Hai")];
  rig.timelinesByLead[10] = [
    { id: 9001, conversationId: 701, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tin đầu 1", occurredAt: "2026-12-13T10:00:00Z", status: "received" },
  ];
  rig.timelinesByLead[11] = [
    { id: 9501, conversationId: 702, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tin đầu 2", occurredAt: "2026-12-13T10:00:00Z", status: "received" },
  ];
}

test("RS #435 screen: 40 conversation-invalidated events cost at most 3 timeline reloads and the last state still lands", async () => {
  const rig = createArea5Rig(`/tmp/rs-435-burst-${Date.now()}`);
  seedTwoLeads(rig);
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-9001", { timeout: 8000 });
  const calls = (lead: number) => rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline" && c.args.leadId === lead).length;
  await pause(300);

  const before = calls(10);
  rig.timelinesByLead[10] = [
    ...(rig.timelinesByLead[10] ?? []),
    { id: 9300, conversationId: 701, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tin cuối đợt", occurredAt: "2026-12-13T10:05:00Z", status: "received" },
  ];
  for (let i = 0; i < 40; i += 1) {
    rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: 701, reason: i % 2 === 0 ? "message" : "profile" } });
  }
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-9300", { timeout: 4000 });
  await pause(600);
  expect(calls(10) - before).toBeLessThanOrEqual(3);
  expect(calls(10) - before).toBeGreaterThanOrEqual(1);
  const settled = calls(10);
  await pause(500);
  expect(calls(10)).toBe(settled);

  // Real-time deltas are never delayed by the coalescer.
  rig.queuedEvents.push({
    name: "conversation-message-delta",
    payload: { conversationId: 701, message: { id: 9400, conversationId: 701, channel: "zalo", direction: "inbound", contentType: "text", textContent: "Delta tức thì", occurredAt: "2026-12-13T10:06:00Z", status: "received" } },
  });
  await app.press("id:mol5-emit-events");
  await app.waitFor("id:msg-bubble-9400", { timeout: 1500 });
});

test("RS #435 screen: switching conversation right after a burst leaves no stale reload for the old one", async () => {
  const rig = createArea5Rig(`/tmp/rs-435-switch-${Date.now()}`);
  seedTwoLeads(rig);
  const app = await openMolArea5(rig);
  await app.waitFor("id:inbox-lead:10", { timeout: 8000 });
  await app.press("id:inbox-lead:10");
  await app.waitFor("id:msg-bubble-9001", { timeout: 8000 });
  await pause(300);
  const calls = (lead: number) => rig.workerCalls.filter((c) => c.op === "conversationActions.contactTimeline" && c.args.leadId === lead).length;

  for (let i = 0; i < 10; i += 1) rig.queuedEvents.push({ name: "conversation-invalidated", payload: { conversationId: 701, reason: "message" } });
  await app.press("id:mol5-emit-events");
  await app.press("id:inbox-lead:11");
  await app.waitFor("id:msg-bubble-9501", { timeout: 8000 });
  expect(app.shows("id:msg-bubble-9001")).toBe(false);
  const oldAfterSwitch = calls(10);
  await pause(700);
  expect(calls(10)).toBe(oldAfterSwitch);
  expect(app.shows("id:msg-bubble-9001")).toBe(false);
  expect(app.shows("id:msg-bubble-9501")).toBe(true);
});
