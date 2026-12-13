/**
 * RS-V4 P2 W5-tsx (#179): AI approval proposals and lead evidence context on the `ai.*` worker ops
 * (`docs/v4/phase2-tsx-migration-plan.md` §2 W5, `docs/v4/w5-tsx-settings-ai.md`).
 *
 * `stores/aiApproval.ts` calls `Ai.*` through `coreBridge.ts`. This file answers the 4 active W5
 * commands with the legacy positional arguments and answers (same pattern as `templatesWorker.ts`),
 * so `aiApproval.ts` and `AiApprovalScreen.tsx` do not change. Records keep the core's snake_case names.
 *
 * Answers as v3: `proposals` reads pages (`pagedWorker.ts`) under the 1 MB reply cap (a single
 * proposal can hold up to 8,000 characters); `leadEvidenceContext` returns the evidence object;
 * `editProposal` and `reviewProposal` answer `null` (v3 returns `()`; the worker answers `true`).
 *
 * Not here: `Ai.pendingProposals` (unused, scheduled for removal in PR-A).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { readAllPages } from "./pagedWorker";

/** The 4 active W5 commands the worker answers once its `ai.proposals` probe passes. */
export const AI_KEYS: readonly string[] = [
  "Ai.proposals",
  "Ai.editProposal",
  "Ai.reviewProposal",
  "Ai.leadEvidenceContext",
];

/** Commands of the module that stay on the native core (unused / out of W5 active scope). */
export const AI_NATIVE_FALLBACK: readonly string[] = ["Ai.pendingProposals"];

export function aiHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  const done = async (op: string, args: Record<string, unknown>): Promise<null> => {
    await call(op, args);
    return null;
  };
  return {
    "Ai.proposals": ([status]) =>
      readAllPages(call, "ai.proposals", typeof status === "string" ? { status } : {}),
    "Ai.editProposal": ([proposal_id, content]) => done("ai.editProposal", { proposal_id, content }),
    "Ai.reviewProposal": ([proposal_id, status, reviewer]) =>
      done("ai.reviewProposal", { proposal_id, status, reviewer }),
    "Ai.leadEvidenceContext": ([lead_id]) => call("ai.leadEvidenceContext", { lead_id }),
  };
}
