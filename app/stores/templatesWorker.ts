/**
 * RS-V4 P2 W4-tsx-a (#177, first part): templates, template folders, email templates and SMTP accounts on the
 * `templates.*` worker ops of W4-rul (#176 slice 1, `docs/v4/rul-core-db.md` "Templates, folders, email templates,
 * SMTP accounts").
 *
 * `TemplatesScreen`, `CampaignCenterScreen`, `EmailOutreachScreen`, `LeadDetail` and `SettingsScreen` call
 * `Templates.*` through `coreBridge.ts`. This file answers 15 of its commands with the legacy positional arguments and
 * answers (same pattern as `convWorker.ts`), so the screens do not change. Records keep the core's snake_case names.
 *
 * Answers as v3: creates and `saveSmtpServer` answer the new id; updates, deletes and `incrementUsage` answer `null`
 * (v3 returns `()`; the worker answers `true`). The four lists are read in pages (`pagedWorker.ts`), never as one
 * unbounded call. `templates.smtpAccounts` never carries a password.
 *
 * Not here: `Templates.testSmtpConnection` (opens a socket, stays native, plan §3) and `Templates.template` (unused).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { readAllPages } from "./pagedWorker";

/** The 15 commands the worker answers once its probe passes. */
export const TEMPLATE_KEYS: readonly string[] = [
  "Templates.list",
  "Templates.createTemplate",
  "Templates.updateTemplate",
  "Templates.deleteTemplate",
  "Templates.incrementUsage",
  "Templates.folders",
  "Templates.createFolder",
  "Templates.deleteFolder",
  "Templates.emailTemplates",
  "Templates.createEmailTemplate",
  "Templates.updateEmailTemplate",
  "Templates.deleteEmailTemplate",
  "Templates.smtpAccounts",
  "Templates.saveSmtpServer",
  "Templates.deleteSmtpServer",
];

/** Commands of the module that stay on the native core. */
export const TEMPLATE_NATIVE_FALLBACK: readonly string[] = ["Templates.testSmtpConnection", "Templates.template"];

const FILTER_MEMBERS = ["channel", "folder_id", "unfiled", "stage", "search_query", "tag"] as const;
const TEMPLATE_MEMBERS = ["folder_id", "name", "channel", "stage", "subject", "content", "media_url", "ai_prompt", "tags_json"] as const;
const SMTP_MEMBERS = ["id", "name", "host", "port", "username", "password", "from_email", "from_name", "security", "created_at"] as const;

function asObject(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/** The listed members of `v` that are set (`null` and `undefined` are "absent" to the worker). */
function pick(v: unknown, members: readonly string[]): Record<string, unknown> {
  const src = asObject(v);
  const out: Record<string, unknown> = {};
  for (const k of members) if (src[k] !== undefined && src[k] !== null) out[k] = src[k];
  return out;
}

export function templateHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  const read = (op: string, base: Record<string, unknown> = {}) => readAllPages(call, op, base);
  const done = async (op: string, args: Record<string, unknown>): Promise<null> => {
    await call(op, args);
    return null;
  };
  return {
    "Templates.list": ([filter]) => read("templates.list", pick(filter, FILTER_MEMBERS)),
    "Templates.createTemplate": ([input]) => call("templates.createTemplate", pick(input, TEMPLATE_MEMBERS)),
    "Templates.updateTemplate": ([input]) => done("templates.updateTemplate", { id: asObject(input).id, ...pick(input, TEMPLATE_MEMBERS) }),
    "Templates.deleteTemplate": ([id]) => done("templates.deleteTemplate", { id }),
    "Templates.incrementUsage": ([id]) => done("templates.incrementUsage", { id }),
    "Templates.folders": () => read("templates.folders"),
    "Templates.createFolder": ([name, color]) => call("templates.createFolder", { name, ...(typeof color === "string" ? { color } : {}) }),
    "Templates.deleteFolder": ([id]) => done("templates.deleteFolder", { id }),
    "Templates.emailTemplates": () => read("templates.emailTemplates"),
    "Templates.createEmailTemplate": ([name, subject, content]) => call("templates.createEmailTemplate", { name, subject, content }),
    "Templates.updateEmailTemplate": ([id, name, subject, content]) => done("templates.updateEmailTemplate", { id, name, subject, content }),
    "Templates.deleteEmailTemplate": ([id]) => done("templates.deleteEmailTemplate", { id }),
    "Templates.smtpAccounts": () => read("templates.smtpAccounts"),
    "Templates.saveSmtpServer": ([server]) => call("templates.saveSmtpServer", pick(server, SMTP_MEMBERS)),
    "Templates.deleteSmtpServer": ([id]) => done("templates.deleteSmtpServer", { id }),
  };
}
