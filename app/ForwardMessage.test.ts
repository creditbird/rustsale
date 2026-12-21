import { expect, test } from "nsh/test";
import { forwardMessageTo, forwardableAttachments, type ForwardDeps } from "./stores/forwardMessage";
import type { TimelineMessage } from "./stores/format";

const base = { id: 11, conversationId: 1, textContent: null, contentType: "text" } as unknown as TimelineMessage;
const imageMsg = (extra: Partial<TimelineMessage> = {}): TimelineMessage =>
  ({
    ...base,
    contentType: "image",
    attachments: [{ id: 40, mediaType: "image", mimeType: "image/png", attachmentType: "image" }],
    ...extra,
  }) as TimelineMessage;

interface Rig {
  deps: ForwardDeps;
  calls: { op: string; args: unknown }[];
}

function rig(opts: { stage?: (conv: number, att: number) => unknown; send?: (a: Record<string, unknown>) => unknown } = {}): Rig {
  const calls: Rig["calls"] = [];
  return {
    calls,
    deps: {
      forwardText: async (args) => {
        calls.push({ op: "forwardText", args });
        return { clientOperationId: String(args.clientOperationId), sourceMessageId: 11, status: "sent", targets: [] };
      },
      stageFromAttachment: async (conv, att) => {
        calls.push({ op: "stage", args: [conv, att] });
        if (opts.stage) return opts.stage(conv, att);
        return { stagedAttachmentId: `st-${conv}-${att}` };
      },
      sendBatch: async (args) => {
        calls.push({ op: "sendBatch", args });
        return opts.send ? opts.send(args) : { ok: true };
      },
    },
  };
}

test("a text message keeps the channel forward op (direct or group alike)", async () => {
  const r = rig();
  const msg = { ...base, textContent: "xin chào" } as TimelineMessage;
  await forwardMessageTo(msg, [2, 3], "op1", r.deps);
  expect(r.calls).toEqual([
    { op: "forwardText", args: { clientOperationId: "op1", sourceMessageId: 11, targetConversationIds: [2, 3] } },
  ]);
});

test("an image is staged per target from the original attachment and sent with sendBatch", async () => {
  const r = rig();
  const res = await forwardMessageTo(imageMsg(), [2, 3], "op2", r.deps);
  expect(r.calls.map((c) => c.op)).toEqual(["stage", "sendBatch", "stage", "sendBatch"]);
  expect(r.calls[0]!.args).toEqual([2, 40]);
  expect(r.calls[1]!.args).toEqual({
    conversationId: 2,
    clientBatchId: "op2-c2",
    parts: [{ clientPartId: "op2-c2-p1", type: "attachment", stagedAttachmentId: "st-2-40" }],
  });
  expect(res?.status).toBe("sent");
  expect(res?.targets.map((t) => t.status)).toEqual(["sent", "sent"]);
});

test("an image with a caption sends the text part first", async () => {
  const r = rig();
  await forwardMessageTo(imageMsg({ textContent: "ảnh đẹp" }), [2], "op3", r.deps);
  expect((r.calls[1]!.args as { parts: unknown[] }).parts).toEqual([
    { clientPartId: "op3-c2-p1", type: "text", text: "ảnh đẹp" },
    { clientPartId: "op3-c2-p2", type: "attachment", stagedAttachmentId: "st-2-40" },
  ]);
});

test("a failing target is reported with a Vietnamese sentence and does not stop the others", async () => {
  const r = rig({
    stage: (conv) => {
      if (conv === 2) throw { code: "forward_media_unavailable" };
      return { stagedAttachmentId: `st-${conv}` };
    },
  });
  const res = await forwardMessageTo(imageMsg(), [2, 3], "op4", r.deps);
  expect(res?.status).toBe("partial");
  expect(res?.targets[0]).toMatchObject({ targetConversationId: 2, status: "failed" });
  expect(res?.targets[0]?.errorMessage).toContain("Không lấy được ảnh hoặc tệp gốc");
  expect(res?.targets[1]).toMatchObject({ targetConversationId: 3, status: "sent" });
  expect(r.calls.filter((c) => c.op === "sendBatch").length).toBe(1);
});

test("a send failure marks only that target failed; all failed gives status failed", async () => {
  const r = rig({ send: () => { throw { code: "forward_source_unsupported" }; } });
  const res = await forwardMessageTo(imageMsg(), [2], "op5", r.deps);
  expect(res?.status).toBe("failed");
  expect(res?.targets[0]?.errorMessage).toContain("chưa chuyển tiếp được");
});

test("a stage answer without an id counts as media unavailable", async () => {
  const r = rig({ stage: () => null });
  const res = await forwardMessageTo(imageMsg(), [2], "op6", r.deps);
  expect(res?.targets[0]?.status).toBe("failed");
  expect(r.calls.some((c) => c.op === "sendBatch")).toBe(false);
});

test("text and link attachment rows are not files", () => {
  const msg = imageMsg({
    attachments: [
      { id: 1, mediaType: "text", mimeType: "text/plain", attachmentType: "text" },
      { id: 2, mediaType: "link", mimeType: "", attachmentType: "link" },
      { id: 3, mediaType: "file", mimeType: "application/pdf", attachmentType: "file" },
      { id: 0, mediaType: "image", mimeType: "image/png" },
    ],
  });
  expect(forwardableAttachments(msg).map((a) => a.id)).toEqual([3]);
});
