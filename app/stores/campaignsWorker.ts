/**
 * RS-V4 P2 W4-tsx-b (#178): outreach templates, WhatsApp campaigns and unified campaigns on the `campaigns.*` worker
 * ops of W4-rul (#176 slices 1-2, `docs/v4/rul-core-db.md` "Campaigns").
 *
 * `CampaignCenterScreen`, `OutreachScreen` and `stores/whatsapp.ts` call `Campaigns.*` through `coreBridge.ts`. This
 * file answers 21 of its commands with the legacy positional arguments and answers (same pattern as
 * `templatesWorker.ts`), so the screens do not change. Records keep the core's snake_case names.
 *
 * Answers as v3: creates and `saveUnifiedCampaign` answer the new id, `enrollLeadsIntoCampaign` the number enrolled;
 * updates, deletes, pauses, resumes, cancels and starts answer `null` (v3 returns `()`; the worker answers `true`).
 * The three lists are read in pages (`pagedWorker.ts`), never as one unbounded call.
 *
 * `populateWhatsappCampaignRecipients` answers the number of rows inserted (op of slice 3 of #176). Not here (they stay
 * on the native core): `startWhatsappCampaign`, `startZaloOutreach` and `sendEmailOutreach` (network jobs, plan §3).
 */
import type { CrmHandler, CrmWorker } from "./crmWorker";
import { readAllPages } from "./pagedWorker";
import { wakeUnifiedCampaignScheduler } from "./unifiedCampaignScheduler";

/** The 21 commands the worker answers once its probe passes. */
export const CAMPAIGN_KEYS: readonly string[] = [
  "Campaigns.outreachTemplates",
  "Campaigns.createOutreachTemplate",
  "Campaigns.updateOutreachTemplate",
  "Campaigns.deleteOutreachTemplate",
  "Campaigns.createWhatsappCampaign",
  "Campaigns.pauseWhatsappCampaign",
  "Campaigns.resumeWhatsappCampaign",
  "Campaigns.cancelWhatsappCampaign",
  "Campaigns.whatsappCampaign",
  "Campaigns.whatsappCampaigns",
  "Campaigns.whatsappCampaignRecipients",
  "Campaigns.startUnifiedCampaign",
  "Campaigns.pauseUnifiedCampaign",
  "Campaigns.enrollLeadsIntoCampaign",
  "Campaigns.unifiedCampaignAnalytics",
  "Campaigns.unifiedCampaignSteps",
  "Campaigns.unifiedCampaignSaveImpact",
  "Campaigns.unifiedCampaigns",
  "Campaigns.saveUnifiedCampaign",
  "Campaigns.deleteUnifiedCampaign",
  "Campaigns.populateWhatsappCampaignRecipients",
];

/** Commands of the module that stay on the native core. */
export const CAMPAIGN_NATIVE_FALLBACK: readonly string[] = [
  "Campaigns.startWhatsappCampaign",
  "Campaigns.startZaloOutreach",
  "Campaigns.sendEmailOutreach",
];

const WA_CREATE_MEMBERS = [
  "name",
  "template_id",
  "assigned_account_ids",
  "rotation_strategy",
  "rate_limit_min_delay_secs",
  "rate_limit_max_delay_secs",
  "burst_limit_per_batch",
  "burst_pause_secs",
  "quiet_hours_enabled",
  "quiet_hours_start",
  "quiet_hours_end",
  "timezone",
] as const;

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

/** `{ limit, offset }` only when the caller gave a number: the worker reads `limit` 0 as "all rows". */
function window(limit: unknown, offset: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof limit === "number") out.limit = limit;
  if (typeof offset === "number") out.offset = offset;
  return out;
}

export function campaignHandlers(worker: CrmWorker): Readonly<Record<string, CrmHandler>> {
  const call = (op: string, args?: Record<string, unknown>) => worker.call(op, args);
  const read = (op: string) => readAllPages(call, op, {});
  const done = async (op: string, args: Record<string, unknown>): Promise<null> => {
    await call(op, args);
    return null;
  };
  return {
    "Campaigns.outreachTemplates": () => read("campaigns.outreachTemplates"),
    "Campaigns.createOutreachTemplate": ([name, content, imageUrl]) =>
      call("campaigns.createOutreachTemplate", { name, content, ...(typeof imageUrl === "string" ? { image_url: imageUrl } : {}) }),
    "Campaigns.updateOutreachTemplate": ([id, name, content, imageUrl]) =>
      done("campaigns.updateOutreachTemplate", { id, name, content, ...(typeof imageUrl === "string" ? { image_url: imageUrl } : {}) }),
    "Campaigns.deleteOutreachTemplate": ([id]) => done("campaigns.deleteOutreachTemplate", { id }),

    "Campaigns.createWhatsappCampaign": ([request]) => call("campaigns.createWhatsappCampaign", pick(request, WA_CREATE_MEMBERS)),
    "Campaigns.pauseWhatsappCampaign": ([id]) => done("campaigns.pauseWhatsappCampaign", { id }),
    "Campaigns.resumeWhatsappCampaign": ([id]) => done("campaigns.resumeWhatsappCampaign", { id }),
    "Campaigns.cancelWhatsappCampaign": ([id]) => done("campaigns.cancelWhatsappCampaign", { id }),
    "Campaigns.whatsappCampaign": ([id]) => call("campaigns.whatsappCampaign", { id }),
    "Campaigns.whatsappCampaigns": () => read("campaigns.whatsappCampaigns"),
    "Campaigns.whatsappCampaignRecipients": ([id, limit, offset]) =>
      call("campaigns.whatsappCampaignRecipients", { campaign_id: id, ...window(limit, offset) }),

    "Campaigns.startUnifiedCampaign": async ([id]) => {
      await call("campaigns.startUnifiedCampaign", { id });
      wakeUnifiedCampaignScheduler();
      return null;
    },
    "Campaigns.pauseUnifiedCampaign": ([id]) => done("campaigns.pauseUnifiedCampaign", { id }),
    "Campaigns.enrollLeadsIntoCampaign": async ([id, leadIds]) => {
      const enrolled = await call("campaigns.enrollLeadsIntoCampaign", { campaign_id: id, lead_ids: leadIds });
      wakeUnifiedCampaignScheduler();
      return enrolled;
    },
    "Campaigns.unifiedCampaignAnalytics": ([id]) => call("campaigns.unifiedCampaignAnalytics", { campaign_id: id }),
    "Campaigns.unifiedCampaignSteps": ([id]) => call("campaigns.unifiedCampaignSteps", { campaign_id: id }),
    "Campaigns.unifiedCampaignSaveImpact": ([id, steps]) => call("campaigns.unifiedCampaignSaveImpact", { campaign_id: id, steps }),
    "Campaigns.unifiedCampaigns": () => read("campaigns.unifiedCampaigns"),
    "Campaigns.saveUnifiedCampaign": async ([campaign, steps, confirmRemovePending]) => {
      const saved = await call("campaigns.saveUnifiedCampaign", {
        campaign,
        steps,
        ...(typeof confirmRemovePending === "boolean" ? { confirm_remove_pending: confirmRemovePending } : {}),
      });
      wakeUnifiedCampaignScheduler();
      return saved;
    },
    "Campaigns.deleteUnifiedCampaign": ([id]) => done("campaigns.deleteUnifiedCampaign", { id }),
    "Campaigns.populateWhatsappCampaignRecipients": ([id, recipients, template]) =>
      call("campaigns.populateWhatsappCampaignRecipients", {
        campaign_id: id,
        recipients,
        ...(typeof template === "string" ? { template } : {}),
      }),
  };
}
