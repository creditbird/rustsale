// RS #432 R3: `rustsale-fb-poller --once` prints `{"event":"conversation-invalidated",...}` NDJSON lines before its summary when
// a reaction lands on an OLD Messenger message (nothing ingested). The runner must forward them so ConversationScreen refreshes.
import { expect, test } from "nsh/test";
import { parseInvalidationEvents, pollFacebookCommentsOnce, FB_POLLER_EVENT, type PollerRunOutput } from "./stores/facebookPoller";

const SUMMARY = (ingested: number, ids: string) =>
  `{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0,"messenger_messages_ingested":${ingested},"messenger_updated_conversation_ids":${ids}}}\n`;
const EVENT = (cid: number, mid: number) =>
  `{"event":"conversation-invalidated","data":{"conversationId":${cid},"leadId":null,"channel":"messenger","reason":"reaction","messageId":${mid}}}\n`;

async function poll(stdout: string, silent = true) {
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const out: PollerRunOutput = { code: 0, signal: null, stdout, stderr: "" };
  const res = await pollFacebookCommentsOnce({
    silent,
    deps: { dataDir: () => "/tmp/rs-432-fb", emit: (name, payload) => void emitted.push({ name, payload }), run: async () => out },
  });
  return { res, emitted };
}

test("parseInvalidationEvents allow-lists conversation-invalidated with a valid data object and caps the count", () => {
  const lines =
    EVENT(7, 70) +
    `{"event":"something-else","data":{"conversationId":8}}\n` +
    `{"event":"conversation-invalidated","data":"nope"}\n` +
    `{"event":"conversation-invalidated","data":{"conversationId":0}}\n` +
    `{"event":"conversation-invalidated","data":[1]}\n` +
    `not json\n` +
    `{"event":"conversation-invalidated","data":{"conversationId":9,"leadId":3,"reason":"x"}}\n` +
    SUMMARY(0, "[7,9]");
  expect(parseInvalidationEvents(lines)).toEqual([
    { conversationId: 7, leadId: null, channel: "messenger", reason: "reaction", messageId: 70 },
    { conversationId: 9, leadId: 3, channel: "messenger", reason: "x", messageId: null },
  ]);
  const many = Array.from({ length: 80 }, (_, i) => EVENT(i + 1, i + 1)).join("");
  expect(parseInvalidationEvents(many)).toHaveLength(50);
});

test("a reaction-only tick (0 ingested) forwards the reaction event and still emits the poller event in background mode", async () => {
  const { res, emitted } = await poll(EVENT(41, 410) + SUMMARY(0, "[41]"));
  expect(res.ok).toBe(true);
  const inv = emitted.filter((e) => e.name === "conversation-invalidated");
  expect(inv).toEqual([{ name: "conversation-invalidated", payload: { conversationId: 41, leadId: null, channel: "messenger", reason: "reaction", messageId: 410 } }]);
  expect(emitted.some((e) => e.name === FB_POLLER_EVENT)).toBe(true);
});

test("0 ingested with updated ids but no event line (older poller) still invalidates those conversations once", async () => {
  const { emitted } = await poll(SUMMARY(0, "[5,6]"));
  expect(emitted.filter((e) => e.name === "conversation-invalidated").map((e) => (e.payload as { conversationId: number }).conversationId)).toEqual([5, 6]);
});

test("ingested > 0 keeps the messenger_sync emission and adds the reaction events; a quiet tick emits nothing in background", async () => {
  const { emitted } = await poll(EVENT(42, 420) + SUMMARY(2, "[41]"));
  const inv = emitted.filter((e) => e.name === "conversation-invalidated").map((e) => (e.payload as { reason: string; conversationId: number }));
  expect(inv).toEqual([
    { conversationId: 41, leadId: null, channel: "messenger", reason: "messenger_sync", messageId: null },
    { conversationId: 42, leadId: null, channel: "messenger", reason: "reaction", messageId: 420 },
  ]);
  const quiet = await poll(SUMMARY(0, "[]"));
  expect(quiet.emitted).toHaveLength(0);
});
