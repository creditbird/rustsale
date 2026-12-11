// RS-V4 #135 / #133 B: TSX -> RulCore -> abi_bridge -> the real `librustsale_core.so` for the conversation exports
// (`rustsale_conv_util`, `rustsale_conv_normalize`). Needs RUSTSALE_RUL_CORE_LIB (scripts/v4/build-rul-core.sh).
import { expect, test } from "nsh/test";
import { RulCore } from "rustsale/native";

const convUtil = (request: unknown) => RulCore.convUtil(request);
const convNormalize = (request: unknown) => RulCore.convNormalize(request);

test("the real core answers the conversation helpers (channel filter of #141)", async () => {
  await RulCore.load();
  const items = [{ channel: "zalo", id: 1 }, { channel: "email", id: 2 }, { channel: "zalo", id: 3 }];
  const answer = (await convUtil({ op: "channel_filter", input: { channels: ["zalo"], items } })) as {
    ok: boolean; count: number; items: { id: number }[];
  };
  expect(answer.ok).toBe(true);
  expect(answer.count).toBe(2);
  expect(answer.items.map((i) => i.id)).toEqual([1, 3]);

  const parsed = (await convUtil({ op: "channel_parse", input: { channels: ["zalo", "ZALO"] } })) as {
    results: { ok: boolean }[];
  };
  expect(parsed.results.map((r) => r.ok)).toEqual([true, false]);
});

test("an answer above the first 64 KiB buffer is retried once and arrives whole", async () => {
  await RulCore.load();
  const items = Array.from({ length: 1500 }, (_, i) => ({ channel: "zalo", id: i, text: "x".repeat(80) }));
  const answer = (await convUtil({ op: "channel_filter", input: { channels: ["zalo"], items } })) as {
    count: number; items: unknown[];
  };
  expect(JSON.stringify(items).length > 65536).toBe(true);
  expect(answer.count).toBe(1500);
  expect(answer.items.length).toBe(1500);
});

test("bad requests come back as codes, and the core still answers afterwards", async () => {
  await RulCore.load();
  let unknownOp = "";
  try { await convUtil({ op: "nope", input: {} }); } catch (e) { unknownOp = (e as { code?: string }).code ?? ""; }
  expect(unknownOp).toBe("unsupported");
  let unknownChannel = "";
  try { await convNormalize({ channel: "fax" }); } catch (e) { unknownChannel = (e as { code?: string }).code ?? ""; }
  expect(unknownChannel).toBe("unsupported");
  let notObject = "";
  try { await convUtil("text"); } catch (e) { notObject = (e as { code?: string }).code ?? ""; }
  expect(notObject).toBe("invalid_request");
  const alive = (await convUtil({ op: "channel_parse", input: { channels: ["zalo"] } })) as {
    results: { ok: boolean }[];
  };
  expect(alive.results.map((r) => r.ok)).toEqual([true]);
});

test("RS-V4 #151: convNormalize rejects lone surrogates with invalid_request and stays alive", async () => {
  await RulCore.load();
  const cases: { label: string; call: () => Promise<unknown> }[] = [
    {
      label: "zalo lone high surrogate",
      call: () =>
        convNormalize({
          channel: "zalo",
          nowMs: 1_789_000_000_123,
          providerAccountKey: "z1",
          selfUid: "s",
          threadType: 0,
          data: {
            msgId: "m1",
            cliMsgId: "c1",
            msgType: "webchat",
            uidFrom: "u1",
            idTo: "g1",
            dName: "K",
            ts: "1788260400000",
            content: "hi \uD83D bad",
          },
        }),
    },
    {
      label: "whatsapp lone low surrogate",
      call: () =>
        convNormalize({
          channel: "whatsapp",
          nowMs: 1_789_000_000_123,
          providerAccountKey: "wa1",
          accountDisplayName: "WA",
          message: {
            id: "w1",
            chat_jid: "84912345678@s.whatsapp.net",
            is_from_me: false,
            sender_jid: "84912345678@s.whatsapp.net",
            text: "hi \uDC00",
            timestamp: "2026-09-01T11:00:00Z",
          },
        }),
    },
    {
      label: "convUtil lone surrogate",
      call: () => convUtil({ op: "channel_parse", input: { channels: ["\uD83D"] } }),
    },
  ];

  for (const c of cases) {
    let caught: { code?: string; message?: string } | null = null;
    try {
      await c.call();
    } catch (e) {
      caught = e as { code?: string; message?: string };
    }
    expect(caught?.code).toBe("invalid_request");
    expect(typeof caught?.message === "string" && caught.message.length > 0).toBe(true);
    expect(String(caught)).not.toBe("[uninitialized]");
  }

  // Core stays alive and accepts valid surrogate pairs (U+1F600) right after the rejections.
  const alive = (await convUtil({ op: "channel_parse", input: { channels: ["zalo"] } })) as {
    results: { ok: boolean }[];
  };
  expect(alive.results.map((r) => r.ok)).toEqual([true]);
  const ok = (await convNormalize({
    channel: "zalo",
    nowMs: 1_789_000_000_123,
    providerAccountKey: "z1",
    selfUid: "s",
    threadType: 0,
    data: {
      msgId: "m2",
      cliMsgId: "c2",
      msgType: "webchat",
      uidFrom: "u1",
      idTo: "g1",
      dName: "K",
      ts: "1788260400000",
      content: "hi \uD83D\uDE00",
    },
  })) as { textContent?: string };
  expect(ok.textContent).toBe("hi 😀");
});
