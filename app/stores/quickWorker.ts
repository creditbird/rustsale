/**
 * RS-V4 P2 W3-tsx (#175), slice 1: the quick reply templates on worker ops.
 *
 * `ConversationScreen.tsx` and `QuickTemplatesPanel.tsx` call `ConversationActions.quickTemplates|createQuickTemplate|
 * updateQuickTemplate|deleteQuickTemplate|markQuickTemplateUsed` through `coreBridge.ts`. This file answers those five
 * commands with the ops of W3-rul (#174, `docs/v4/rul-core-db.md` "Quick templates"), in the legacy argument and answer
 * shapes, so the screens do not change. Same pattern as `convWorker.ts`: a `CrmWorker` is injected, nothing native is
 * imported, and `workerWire.ts` routes the keys only when its probe passes.
 *
 * Answers as v3: create and update answer the template, delete and mark-used answer `null` (the worker answers `true`).
 * Errors keep the v3 texts (`Template not found`, `Shortcut already in use by another template`, ...), which the
 * worker's `{err}` replies already carry.
 *
 * The list is paged: a reply is capped at 1 MB (`WORKER_PROTOCOL.md` §1) and 500 active templates of 4,000 characters
 * are about 2 MB, so the handler reads pages of `PAGE` rows and joins them. A caller that passes `limit` or `offset`
 * gets exactly that one page. `searchQuery` (a v3 field no screen sends; the pickers rank in TSX with
 * `rankQuickTemplates`) has no worker op and is refused instead of being dropped silently.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";

/** Rows per page when the handler reads the whole list. 100 templates stay far below the 1 MB reply cap in practice. */
export const QUICK_PAGE = 100;
/** Pages the handler reads at most (10,000 rows); a worker that never answers a short page cannot loop forever. */
const MAX_PAGES = 100;

/** The five commands; the probe in `workerWire.ts` decides whether they are routed. */
export const QUICK_KEYS: readonly string[] = [
  "ConversationActions.quickTemplates",
  "ConversationActions.createQuickTemplate",
  "ConversationActions.updateQuickTemplate",
  "ConversationActions.deleteQuickTemplate",
  "ConversationActions.markQuickTemplateUsed",
];

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function compact(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(o)) if (o[k] !== undefined) out[k] = o[k];
  return out;
}

/** A null or non-string optional member is "absent" to the worker (a non-string value would be a `-100`). */
function optString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function optBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

function nonNegativeInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined;
}

export function quickHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args === undefined ? undefined : compact(args));
  return {
    "ConversationActions.quickTemplates": async ([req]) => {
      const { includeInactive, category, searchQuery, limit, offset } = asObject(req);
      if (typeof searchQuery === "string" && searchQuery.trim() !== "") {
        throw new Error("quickTemplates: searchQuery has no worker op; rank the list with rankQuickTemplates");
      }
      const base = { includeInactive: optBool(includeInactive), category: optString(category) };
      const onePage = nonNegativeInt(limit) !== undefined || nonNegativeInt(offset) !== undefined;
      if (onePage) return call("conversationActions.quickTemplates", { ...base, limit: nonNegativeInt(limit), offset: nonNegativeInt(offset) });
      const rows: unknown[] = [];
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const reply = await call("conversationActions.quickTemplates", { ...base, limit: QUICK_PAGE, offset: page * QUICK_PAGE });
        if (!Array.isArray(reply)) return rows;
        rows.push(...reply);
        if (reply.length < QUICK_PAGE) break;
      }
      return rows;
    },
    "ConversationActions.createQuickTemplate": ([req]) => {
      const { shortcut, title, bodyText, content, category } = asObject(req);
      return call("conversationActions.createQuickTemplate", { shortcut, title, bodyText: bodyText ?? content, category: optString(category) });
    },
    "ConversationActions.updateQuickTemplate": ([req]) => {
      const { id, shortcut, title, bodyText, content, category, isActive } = asObject(req);
      return call("conversationActions.updateQuickTemplate", { id, shortcut, title, bodyText: bodyText ?? content, category: optString(category), isActive: optBool(isActive) });
    },
    "ConversationActions.deleteQuickTemplate": async ([req]) => {
      const { id } = asObject(req);
      await call("conversationActions.deleteQuickTemplate", { id });
      return null;
    },
    "ConversationActions.markQuickTemplateUsed": async ([req]) => {
      const { id } = asObject(req);
      await call("conversationActions.markQuickTemplateUsed", { id });
      return null;
    },
  };
}
