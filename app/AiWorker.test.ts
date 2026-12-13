import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { AI_KEYS, AI_NATIVE_FALLBACK, aiHandlers } from "./stores/aiWorker";
import { MAX_PAGES, PAGE } from "./stores/pagedWorker";
import { WorkerError } from "./worker/errors";
import { laneOf } from "./worker/pool";

type Call = { op: string; args: Record<string, unknown> | undefined };

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker ops. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" && args.limit > 0 ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

const rows = (v: unknown) => (Array.isArray(v) ? v.length : -1);

test("the slice answers 4 active Ai commands; pendingProposals stays native", () => {
  const h = aiHandlers(fake(() => true).worker);
  expect([...AI_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(AI_KEYS).toHaveLength(4);
  for (const key of AI_NATIVE_FALLBACK) expect(AI_KEYS).not.toContain(key);
});

test("proposals reads in pages of 40 and joins them, omitting status when null or absent", async () => {
  expect(PAGE).toBe(40);
  const { worker, calls } = fake(pager(90));
  const got = await aiHandlers(worker)["Ai.proposals"]?.([null]);
  expect(rows(got)).toBe(90);
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["ai.proposals", { limit: 40, offset: 0 }],
    ["ai.proposals", { limit: 40, offset: 40 }],
    ["ai.proposals", { limit: 40, offset: 80 }],
  ]);

  const filtered = fake(pager(2));
  await aiHandlers(filtered.worker)["Ai.proposals"]?.(["PENDING"]);
  await aiHandlers(filtered.worker)["Ai.proposals"]?.([]);
  expect(filtered.calls.map((c) => c.args)).toEqual([
    { status: "PENDING", limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
  ]);
});

test("a proposals page answered with -102 is halved down to 1 row; an oversized single row fails", async () => {
  const serve = pager(100);
  const { worker, calls } = fake((op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  });
  const got = await aiHandlers(worker)["Ai.proposals"]?.([null]);
  expect(rows(got)).toBe(100);
  expect(calls.some((c) => c.args?.limit === 40) && calls.some((c) => c.args?.limit === 10)).toBe(true);

  const big = fake(() => {
    throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
  });
  let code: unknown = null;
  try {
    await aiHandlers(big.worker)["Ai.proposals"]?.(["PENDING"]);
  } catch (e) {
    code = e instanceof WorkerError ? e.code : String(e);
  }
  expect(code).toBe(-102);
  expect(big.calls.map((c) => c.args?.limit)).toEqual([40, 20, 10, 5, 3, 2, 1]);
});

test("proposals throws at MAX_PAGES instead of returning a truncated list", async () => {
  const { worker, calls } = fake(() => Array.from({ length: PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await aiHandlers(worker)["Ai.proposals"]?.([null]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(calls).toHaveLength(MAX_PAGES);
  expect(message).toContain("more than");
});

test("editProposal, reviewProposal and leadEvidenceContext map positional arguments and v3 answers", async () => {
  const evidence = { lead_id: 7, lead_name: "An", recent_messages: [], known_products: [], categories: [], verified_channels: [] };
  const { worker, calls } = fake((op) => (op === "ai.leadEvidenceContext" ? evidence : true));
  const h = aiHandlers(worker);
  expect(await h["Ai.editProposal"]?.([11, "Updated text"])).toBeNull();
  expect(await h["Ai.reviewProposal"]?.([11, "APPROVED", "Human Reviewer"])).toBeNull();
  expect(await h["Ai.leadEvidenceContext"]?.([7])).toEqual(evidence);
  expect(calls).toEqual([
    { op: "ai.editProposal", args: { proposal_id: 11, content: "Updated text" } },
    { op: "ai.reviewProposal", args: { proposal_id: 11, status: "APPROVED", reviewer: "Human Reviewer" } },
    { op: "ai.leadEvidenceContext", args: { lead_id: 7 } },
  ]);
});

test("worker errors reach the caller unchanged and are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "AI proposal 11 is already APPROVED; only a pending proposal can be edited", true);
  });
  let message = "";
  try {
    await aiHandlers(worker)["Ai.editProposal"]?.([11, "x"]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toBe("AI proposal 11 is already APPROVED; only a pending proposal can be edited");
  expect(calls).toHaveLength(1);
});

test("laneOf sends ai reads to readers and ai writes to the writer", () => {
  for (const op of ["ai.proposals", "ai.leadEvidenceContext"]) expect(laneOf(op)).toBe("read");
  for (const op of ["ai.editProposal", "ai.reviewProposal"]) expect(laneOf(op)).toBe("write");
});
