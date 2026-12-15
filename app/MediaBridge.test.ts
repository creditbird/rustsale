import { expect, test } from "nsh/test";
import { MEDIA_BRIDGE_KEYS, mediaHandlers } from "./stores/mediaBridge";

test("the media bridge answers exactly the attachment and QR keys, each as a ConversationNetwork command", () => {
  const handlers = mediaHandlers(async () => "/tmp/rs-media-bridge");
  expect(Object.keys(handlers).sort()).toEqual([...MEDIA_BRIDGE_KEYS].sort());
  expect(MEDIA_BRIDGE_KEYS).toHaveLength(7);
  for (const key of MEDIA_BRIDGE_KEYS) expect(key.startsWith("ConversationNetwork.")).toBe(true);
});

test("a handler that is not given a data folder never runs: the folder is asked once per call, lazily", async () => {
  let asked = 0;
  const handlers = mediaHandlers(async () => {
    asked += 1;
    return "/tmp/rs-media-bridge";
  });
  expect(asked).toBe(0);
  // `discardStagedAttachment` needs no folder: building the handlers or discarding must not ask for one.
  await handlers["ConversationNetwork.discardStagedAttachment"](["not-a-staged-id"]).catch(() => undefined);
  expect(asked).toBe(0);
});
