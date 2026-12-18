// RS #437: `rustsale-fb-poller --once` prints a `reason: "profile"` event when it enriches a Messenger profile (name, photo). The
// event may name no single conversation (`conversationId` 0 / null / missing), and the runner must still forward it so
// ConversationScreen reloads the inbox. Every other reason still needs a positive conversation id.
import { expect, test } from "nsh/test";
import { parseInvalidationEvents, pollFacebookCommentsOnce, FB_POLLER_EVENT, type PollerRunOutput } from "./stores/facebookPoller";

const SUMMARY = (ingested: number, ids: string) =>
  `{"ok":{"pages_polled":1,"posts_scanned":0,"comments_seen":0,"matched":0,"liked":0,"public_replied":0,"private_replied":0,"skipped":0,"failed":0,"messenger_messages_ingested":${ingested},"messenger_updated_conversation_ids":${ids}}}\n`;
const EVENT = (data: string) => `{"event":"conversation-invalidated","data":${data}}\n`;

async function poll(stdout: string, silent = true) {
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const out: PollerRunOutput = { code: 0, signal: null, stdout, stderr: "" };
  const res = await pollFacebookCommentsOnce({
    silent,
    deps: { dataDir: () => "/tmp/rs-437-fb", emit: (name, payload) => void emitted.push({ name, payload }), run: async () => out },
  });
  return { res, emitted };
}
const invalidations = (emitted: Array<{ name: string; payload: unknown }>) => emitted.filter((e) => e.name === "conversation-invalidated").map((e) => e.payload);

test("RS #437: parseInvalidationEvents keeps a profile event with a positive, zero, null or missing conversationId", () => {
  const lines =
    EVENT(`{"conversationId":12,"leadId":3,"channel":"messenger","reason":"profile","messageId":null}`) +
    EVENT(`{"conversationId":0,"reason":"profile"}`) +
    EVENT(`{"conversationId":null,"reason":"profile","channel":"messenger"}`) +
    EVENT(`{"reason":"profile"}`) +
    SUMMARY(0, "[]");
  expect(parseInvalidationEvents(lines)).toEqual([
    { conversationId: 12, leadId: 3, channel: "messenger", reason: "profile", messageId: null },
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
  ]);
});

test("RS #437: any other reason (reaction, messenger_sync, a strange one, none) still needs a positive conversationId", () => {
  const bad = ["reaction", "messenger_sync", "metadata", "weird", ""];
  for (const reason of bad) {
    for (const idPart of [`"conversationId":0,`, `"conversationId":null,`, `"conversationId":-4,`, `"conversationId":"7",`, ""]) {
      const data = reason === "" ? `{${idPart}"x":1}` : `{${idPart}"reason":"${reason}"}`;
      expect(parseInvalidationEvents(EVENT(data))).toEqual([]);
    }
  }
  // A malformed profile line is still ignored: not an object, wrong event name.
  expect(parseInvalidationEvents(EVENT(`"profile"`) + EVENT(`[1]`) + `{"event":"other","data":{"reason":"profile"}}\n`)).toEqual([]);
  // A profile event with a negative or fractional id is not a positive id, but it names no conversation, so it is a profile-wide refresh.
  expect(parseInvalidationEvents(EVENT(`{"conversationId":-4,"reason":"profile"}`))).toEqual([
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
  ]);
});

test("RS #437: pollFacebookCommentsOnce forwards a profile event with id 0 / null and a positive id, in background mode too", async () => {
  const stdout =
    EVENT(`{"conversationId":0,"leadId":null,"channel":"messenger","reason":"profile","messageId":null}`) +
    EVENT(`{"conversationId":null,"channel":"messenger","reason":"profile"}`) +
    EVENT(`{"conversationId":33,"leadId":5,"channel":"messenger","reason":"profile","messageId":null}`) +
    EVENT(`{"conversationId":0,"reason":"reaction","messageId":9}`) +
    SUMMARY(0, "[]");
  const { res, emitted } = await poll(stdout);
  expect(res.ok).toBe(true);
  expect(invalidations(emitted)).toEqual([
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
    { conversationId: null, leadId: null, channel: "messenger", reason: "profile", messageId: null },
    { conversationId: 33, leadId: 5, channel: "messenger", reason: "profile", messageId: null },
  ]);
  // The poller summary event still goes out (invalidated > 0 wakes the UI even in a quiet background tick).
  expect(emitted.some((e) => e.name === FB_POLLER_EVENT)).toBe(true);
});

test("RS #437: a profile event does not hide the older-poller fallback for conversations it did not name", async () => {
  const { emitted } = await poll(EVENT(`{"conversationId":0,"reason":"profile"}`) + EVENT(`{"conversationId":6,"reason":"profile"}`) + SUMMARY(0, "[6,7]"));
  expect(invalidations(emitted).map((p) => (p as { conversationId: number | null; reason: string }).conversationId)).toEqual([null, 6, 7]);
});
