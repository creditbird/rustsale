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
 * The list is paged: a reply is capped at 1 MB (`WORKER_PROTOCOL.md` §1) and the template limits are in characters (body 4,000,
 * title 100), so a Vietnamese row is up to ~12 KB in UTF-8 (a 4-byte character: ~16.6 KB). The handler reads pages of
 * `QUICK_PAGE` (40) rows, about 660 KB in the worst case. If a page still answers `-102` (reply too large) it is halved
 * and read again, down to one row, so one oversized page never fails the whole list. Alice's repro for the old 100-row
 * page: 120 templates of 4,000 `ệ` gave `-102`. A caller that passes a positive `limit` gets that one page (also halved on
 * `-102`); `limit` 0 or absent means "all rows from `offset`", and `offset` is never sent without a `limit`, because the worker
 * reads an absent or zero `limit` as every row. `searchQuery` (a v3 field no screen sends; the pickers rank in TSX with
 * `rankQuickTemplates`) has no worker op and is refused instead of being dropped silently. A list that does not end
 * within `MAX_PAGES` throws instead of coming back truncated.
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { CoreError } from "./coreError";
import { WorkerError } from "../worker/errors";

/** Rows per page when the handler reads the whole list: 40 rows of 4,000 four-byte characters stay under the 1 MB reply cap. */
export const QUICK_PAGE = 40;
/** Pages the handler reads at most (10,000 rows); a worker that never answers a short page cannot loop forever. */
export const QUICK_MAX_PAGES = 250;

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

/** A worker answer of `-102` (or the client's own `REPLY_TOO_LARGE`): the page did not fit in one reply. */
function replyTooLarge(e: unknown): boolean {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return code === -102 || code === "REPLY_TOO_LARGE";
}

/** Maps quick-template worker `APP_ERROR` texts to stable v3 domain codes (`-324` / `-323`). */
function mapQuickTemplateError(e: unknown): unknown {
  if (e instanceof WorkerError && e.code === "APP_ERROR") {
    if (/shortcut already (?:exists|in use)/iu.test(e.message)) {
      return new CoreError("template_shortcut_conflict", e.message);
    }
    if (/template limit\b/iu.test(e.message)) {
      return new CoreError("template_limit_exceeded", e.message);
    }
  }
  return e;
}

export function quickHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = async (op: string, args?: Record<string, unknown>) => {
    try {
      return await worker.call(op, args === undefined ? undefined : compact(args));
    } catch (e) {
      throw mapQuickTemplateError(e);
    }
  };
  return {
    "ConversationActions.quickTemplates": async ([req]) => {
      const { includeInactive, category, searchQuery, limit, offset } = asObject(req);
      if (typeof searchQuery === "string" && searchQuery.trim() !== "") {
        throw new Error("quickTemplates: searchQuery has no worker op; rank the list with rankQuickTemplates");
      }
      const base = { includeInactive: optBool(includeInactive), category: optString(category) };
      /** `limit` rows from `offset`; a too-large reply halves the page. A short answer means the list ended. */
      const readPage = async (offset: number, size: number): Promise<unknown[]> => {
        let reply: unknown;
        try {
          reply = await call("conversationActions.quickTemplates", { ...base, limit: size, offset });
        } catch (e) {
          if (!replyTooLarge(e) || size <= 1) throw e;
          const half = Math.ceil(size / 2);
          const first = await readPage(offset, half);
          if (first.length < half) return first;
          return first.concat(await readPage(offset + half, size - half));
        }
        return Array.isArray(reply) ? reply : [];
      };
      const wanted = nonNegativeInt(limit);
      const start = nonNegativeInt(offset) ?? 0;
      if (wanted !== undefined && wanted > 0) return readPage(start, wanted);
      const rows: unknown[] = [];
      for (let page = 0; page < QUICK_MAX_PAGES; page += 1) {
        const got = await readPage(start + page * QUICK_PAGE, QUICK_PAGE);
        rows.push(...got);
        if (got.length < QUICK_PAGE) return rows;
      }
      throw new Error(`quickTemplates: more than ${QUICK_MAX_PAGES * QUICK_PAGE} templates; narrow the list with category`);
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
