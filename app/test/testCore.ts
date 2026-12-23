/**
 * RS-V4 #187: Pure-TSX stateful in-memory test core & `openTestApp()` helper.
 *
 * Replaces `Host.start(dir)` and `open("./App.tsx", { modules: { ... } })` with a hand-made native module across the UI test
 * suite so every test runs in headless `nsh test` with zero native-module dependency and zero Rust build:
 * - `startTestCore(dir)` opens or reuses a per-folder in-memory database seeded with the exact v3 default rows
 *   (`Sarah Harrington`, `Jordan Smith`, `lele`, 2 deals, 1 activity) and wires `coreBridge` (`coreRoute.ts`),
 *   `core.ts`, `engineOps.ts`, and `Demo` (`demoHarness.ts`) in the test VM to that state.
 * - `openTestApp(options)` opens `./harness/TestApp.tsx` (or `EventApp.tsx` / `ChannelFilterEventApp.tsx`) and
 *   intercepts the harness's `process.run("__rs_test_rpc__", ...)` calls so the app VM shares the exact same live
 *   state plus any per-test `overrides: { "Module.fn": ... }`.
 */
import { open, type OpenOptions } from "nsh/test";
import type { FakeSystem } from "../gapFakes";
import { gapModules } from "../gapFakes";
import { configureCoreRuntime } from "../stores/core";
import { CoreError } from "../stores/coreError";
import { registerRulPort, setRouteAllForTests } from "../stores/coreRoute";
import { useEngineCaller } from "../stores/engineOps";
import { inboxCounts, pageInbox, parseInboxQuery, type InboxRow } from "../stores/inboxPage";
import { parseAccountIds, parseChannelSelection } from "../stores/inboxFilter";
import { configureDemoHarness, type DemoSeedDriver } from "./demoHarness";
import {
  DEMO_ACCOUNT,
  demoConversations,
  demoJobs,
  demoZaloAccount,
} from "../testkit/fixtures";
import { memoryFs } from "../testkit/sandbox";
import {
  applyStorageClear,
  applyStorageSetLimit,
  cloneStorageSummary,
  defaultStorageSummary,
} from "../testkit/settingsOps";
import { mapStorageError, type StorageClearCacheArgs, type StorageSetLimitArgs, type StorageSummary } from "../stores/storageOps";

const TEST_RPC_PROGRAM = "__rs_test_rpc__";

export type TestOverrideFn = (...args: any[]) => unknown;
export type TestOverrides = Record<string, TestOverrideFn>;

export interface OpenTestAppOptions extends Omit<OpenOptions, "modules"> {
  /** Override entry point; `"./App.tsx"` is mapped to `"./harness/TestApp.tsx"`. */
  entry?: string;
  /** Per-command overrides keyed by `"Module.command"` (e.g. `"GoogleMaps.createJob"`). */
  overrides?: TestOverrides;
  /** Optional fake disk / OS system merged via `gapModules(sys)`. */
  sys?: FakeSystem;
  /** Additional NSH runtime module stubs (e.g. `"nsh/updater"`, `gapModules(sys)`). */
  modules?: OpenOptions["modules"];
}

interface LeadRow {
  id: number;
  name: string;
  company: string;
  status: string;
  value: number;
  last_activity: string;
  owner: string;
  email: string | null;
  phone: string | null;
  about: string | null;
  address: string | null;
  has_zalo: number | null;
  zalo_status: string;
  zalo_reached: number;
  zalo_uid: string | null;
  created_at: string;
}

interface DealRow {
  id: number;
  lead_id: number;
  lead_name: string;
  title: string;
  value: number;
  currency: string;
  stage: string;
  created_at: string;
}

interface ActivityRow {
  id: number;
  lead_id: number;
  lead_name: string;
  activity_type: string;
  content: string;
  created_at: string;
  performed_by: string;
}

interface CategoryRow {
  id: number;
  name: string;
  created_at: string;
}

interface MessageRow {
  id: number;
  conversationId: number;
  providerMessageId: string;
  channel: string;
  direction: string;
  contentType: string;
  textContent: string | null;
  content?: Record<string, unknown> | null;
  mediaUrl: string | null;
  occurredAt: string;
  status: string;
  senderName: string | null;
  senderIdentity: string | null;
  senderExternalId: string | null;
  attachments: unknown[];
  reactions: unknown[];
}

interface ConversationRecord {
  id: number;
  channel: string;
  channelAccountId: number;
  accountKey: string;
  externalThreadId: string;
  title: string;
  kind: "direct" | "group" | "email_thread";
  status: string;
  lastMessageAt: string;
  unreadCount: number;
  leadId: number | null;
  identityId: number;
  messages: MessageRow[];
  pinnedMessageIds: Set<number>;
  deleted: boolean;
}

interface QuickTemplateRow {
  id: number;
  shortcut: string;
  title: string;
  bodyText: string;
  category: string | null;
  isActive: boolean;
  usageCount: number;
  createdAt: string;
  updatedAt: string;
}

interface TemplateFolderRow {
  id: number;
  name: string;
  color: string;
  created_at: string;
}

interface TemplateRow {
  id: number;
  folder_id: number | null;
  name: string;
  channel: string;
  stage: string;
  subject: string | null;
  content: string;
  media_url: string | null;
  ai_prompt: string | null;
  tags_json: string;
  usage_count: number;
  created_at: string;
  updated_at: string;
}

interface EmailTemplateRow {
  id: number;
  name: string;
  subject: string;
  content: string;
  created_at: string;
}

interface SmtpServerRow {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  from_email: string;
  from_name: string | null;
  security: string;
  created_at: string;
}

interface EmailAccountRow {
  id: number;
  channelAccountId: number;
  legacySmtpServerId: number | null;
  name: string;
  label: string | null;
  colorTag: string;
  isDefault: boolean;
  enabled: boolean;
  pausedAt: string | null;
  authType: string;
  fromEmail: string;
  fromName: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: string;
  smtpUsername: string;
  imapEnabled: boolean;
  imapHost: string;
  imapPort: number;
  imapSecurity: string;
  imapUsername: string;
  syncFolders: string[];
  signatureText: string;
  hasPassword: boolean;
  connectionStatus: string;
  lastError: string | null;
  lastUidValidity: number | null;
  lastUid: number;
}

interface OutreachTemplateRow {
  id: number;
  name: string;
  content: string;
  image_url: string | null;
  created_at: string;
}

interface WaCampaignRow {
  id: number;
  name: string;
  status: string;
  template_id: number | null;
  assigned_account_ids: number[];
  rotation_strategy?: "round_robin" | "sticky";
  pause_reason?: string | null;
  rate_limit_min_delay_secs: number;
  rate_limit_max_delay_secs: number;
  burst_limit_per_batch: number;
  burst_pause_secs: number;
  quiet_hours_enabled: boolean;
  quiet_hours_start: string;
  quiet_hours_end: string;
  timezone: string;
  total_recipients: number;
  sent_count: number;
  delivered_count: number;
  read_count: number;
  failed_count: number;
  skipped_count: number;
  created_at: string;
  updated_at: string;
  recipients: Array<{
    id: number;
    campaign_id: number;
    lead_id: number | null;
    recipient_phone_raw: string;
    recipient_phone_e164: string;
    status: string;
    skip_reason: string | null;
    rendered_text: string | null;
    attempt_count: number;
    last_error: string | null;
  }>;
}

interface UnifiedCampaignRow {
  id: number;
  name: string;
  description: string | null;
  status: string;
  channel_strategy: string;
  schedule_config_json: string | null;
  created_at: string;
  updated_at: string;
  steps: Array<Record<string, unknown>>;
  retired_steps: Array<Record<string, unknown>>;
  enrolled_lead_ids: number[];
  cancelled_executions: number;
}

interface ScraperJobRow {
  id: string;
  version: number;
  keyword: string;
  location: string;
  status: string;
  stage: string;
  mode: string;
  bbox?: number[];
  step_km?: number;
  headless: boolean;
  businesses_discovered: number;
  total_discovered: number;
  total_qualified: number;
  discovered_count: number;
  qualified_count: number;
  total_units: number;
  processed_units: number;
  failed_units: number;
  started_at: string;
  created_at: string;
  units: Array<Record<string, unknown>>;
  places: Array<Record<string, unknown>>;
}

function nowIso(): string {
  return new Date().toISOString();
}

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function normStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function lower(v: unknown): string {
  return typeof v === "string" ? v.toLowerCase() : "";
}

class TestCoreState {
  readonly dir: string;
  nextLeadId = 4;
  nextDealId = 3;
  nextActivityId = 2;
  nextCategoryId = 1;
  nextConvId = 100;
  nextMsgId = 1000;
  nextQuickId = 1;
  nextFolderId = 1;
  nextTemplateId = 1;
  nextEmailTemplateId = 1;
  nextSmtpId = 1;
  nextOutreachTemplateId = 1;
  nextWaCampaignId = 1;
  nextUnifiedCampaignId = 1;
  nextRecipientId = 1;
  nextJobSeq = 1;
  nextFbAccountId = 1;
  nextFbPostId = 1;
  nextFbAutoId = 1;

  leads: LeadRow[];
  deals: DealRow[];
  activities: ActivityRow[];
  categories: CategoryRow[] = [];
  leadCategories = new Map<number, Set<number>>();

  conversations: ConversationRecord[] = [];
  directAccounts: Array<Record<string, unknown>> = [];
  zaloAccounts: Array<Record<string, unknown>> = [];
  whatsappAccounts: Array<Record<string, unknown>> = [];
  /** RS #570: per-account metadata overrides for in-memory `Accounts.*` RPCs. */
  accountMeta = new Map<
    number,
    {
      label?: string | null;
      colorTag?: string;
      isDefault?: boolean;
      pausedAt?: string | null;
      proxyUrl?: string | null;
      ratePolicyJson?: string;
      todayOutbound?: number;
      todayColdOutbound?: number;
      todayFailed?: number;
    }
  >();
  quickTemplates: QuickTemplateRow[] = [];

  folders: TemplateFolderRow[] = [];
  templates: TemplateRow[] = [];
  emailTemplates: EmailTemplateRow[] = [];
  smtpServers: SmtpServerRow[] = [];
  emailAccounts: EmailAccountRow[] = [];
  private nextEmailAccountId = 500;

  outreachTemplates: OutreachTemplateRow[] = [];
  waCampaigns: WaCampaignRow[] = [];
  unifiedCampaigns: UnifiedCampaignRow[] = [];

  scraperJobs: ScraperJobRow[] = [];
  aiProposals: Array<Record<string, unknown>> = [];
  fbAccounts: Array<Record<string, unknown>> = [];
  fbPosts: Array<Record<string, unknown>> = [];
  fbAutomations: Array<Record<string, unknown>> = [];
  fbLogs: Array<Record<string, unknown>> = [];

  currency = { base_currency: "VND", exchange_rate: 25000 };
  language = { language: "vi" };
  notifications = { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false };
  tray = { close_to_tray: false, dnd_enabled: false };
  autostart = { enabled: false };
  storage: StorageSummary = defaultStorageSummary();

  private demoSeeded = false;
  private zaloSeeded = false;

  constructor(dir: string) {
    this.dir = dir;
    this.leads = [
      {
        id: 1,
        name: "Sarah Harrington",
        company: "Acme Corp",
        status: "Qualified",
        value: 45000000,
        last_activity: "2026-07-15T10:00:00Z",
        owner: "Alex Rivera",
        email: "sarah@acme.com",
        phone: "+12345678",
        about: "CTO of Acme Corp",
        address: "123 Main St, New York",
        has_zalo: 1,
        zalo_status: "HAS_ZALO",
        zalo_reached: 0,
        zalo_uid: null,
        created_at: "2026-07-15T10:00:00Z",
      },
      {
        id: 2,
        name: "Jordan Smith",
        company: "CloudSync",
        status: "New",
        value: 15000000,
        last_activity: "2026-07-16T15:30:00Z",
        owner: "Jordan Smith",
        email: "jordan@cloudsync.com",
        phone: "+87654321",
        about: "Procurement lead",
        address: "456 Oak Ave, Boston",
        has_zalo: null,
        zalo_status: "UNTESTED",
        zalo_reached: 0,
        zalo_uid: null,
        created_at: "2026-07-16T15:30:00Z",
      },
      {
        id: 3,
        name: "lele",
        company: "Zalo Corp",
        status: "Qualified",
        value: 20000000,
        last_activity: "2026-07-17T12:00:00Z",
        owner: "Alex Rivera",
        email: "lele@example.com",
        phone: "+84987654321",
        about: "Zalo developer",
        address: "789 Pine Rd, Seattle",
        has_zalo: 1,
        zalo_status: "HAS_ZALO",
        zalo_reached: 1,
        zalo_uid: null,
        created_at: "2026-07-17T12:00:00Z",
      },
    ];
    this.deals = [
      {
        id: 1,
        lead_id: 1,
        lead_name: "Sarah Harrington",
        title: "Acme Platform Expansion",
        value: 45000000,
        currency: "VND",
        stage: "Proposal",
        created_at: "2026-07-15T10:00:00Z",
      },
      {
        id: 2,
        lead_id: 2,
        lead_name: "Jordan Smith",
        title: "CloudSync Core Migration",
        value: 15000000,
        currency: "VND",
        stage: "Prospecting",
        created_at: "2026-07-16T15:30:00Z",
      },
    ];
    this.activities = [
      {
        id: 1,
        lead_id: 1,
        lead_name: "Sarah Harrington",
        activity_type: "Email",
        content: "Initial discovery email sent.",
        created_at: "2026-07-15T10:00:00Z",
        performed_by: "Alex Rivera",
      },
    ];
  }

  private leadName(id: number): string {
    return this.leads.find((l) => l.id === id)?.name ?? `Lead #${id}`;
  }

  private leadCategoriesList(leadId: number): CategoryRow[] {
    const ids = this.leadCategories.get(leadId);
    if (!ids) return [];
    return this.categories.filter((c) => ids.has(c.id));
  }

  /** The seeded conversation with the most messages (the long-thread scroll tests open it). */
  private longConversation(): { longConversationId: number; longConversationMessages: number } {
    let best: { id: number; messages: readonly unknown[] } | null = null;
    for (const c of this.conversations) {
      if (best === null || c.messages.length > best.messages.length) best = c;
    }
    return { longConversationId: best?.id ?? 0, longConversationMessages: best?.messages.length ?? 0 };
  }

  demoDriver(): DemoSeedDriver {
    return {
      seed: async () => {
        if (this.demoSeeded) {
          return {
            conversations: this.conversations.length,
            messages: this.conversations.reduce((n, c) => n + c.messages.length, 0),
            jobs: this.scraperJobs.length,
            places: this.scraperJobs.reduce((n, j) => n + j.places.length, 0),
            ...this.longConversation(),
          };
        }
        this.demoSeeded = true;
        if (!this.directAccounts.some((a) => a.providerAccountKey === DEMO_ACCOUNT.key)) {
          this.directAccounts.push({
            id: 1,
            channel: DEMO_ACCOUNT.channel,
            providerAccountKey: DEMO_ACCOUNT.key,
            displayName: DEMO_ACCOUNT.displayName,
            connectionStatus: DEMO_ACCOUNT.connectionStatus,
          });
        }
        let msgCount = 0;
        for (const dc of demoConversations()) {
          const messages: MessageRow[] = dc.messages.map((m) => {
            msgCount += 1;
            const id = this.nextMsgId++;
            return {
              id,
              conversationId: dc.id,
              providerMessageId: m.providerMessageId,
              channel: "zalo",
              direction: m.direction,
              contentType: m.contentType,
              textContent: m.text,
              mediaUrl: null,
              occurredAt: m.at,
              status: m.status,
              senderName: m.direction === "inbound" ? dc.title : "Bạn",
              senderIdentity: m.senderIdentity,
              senderExternalId: m.senderIdentity,
              attachments: [],
              reactions: [],
            };
          });
          this.conversations.push({
            id: dc.id,
            channel: "zalo",
            channelAccountId: 1,
            accountKey: DEMO_ACCOUNT.key,
            externalThreadId: dc.externalThreadId,
            title: dc.title,
            kind: "direct",
            status: "active",
            lastMessageAt: dc.lastMessageAt,
            unreadCount: dc.id === 3 ? 2 : dc.id === 1 ? 1 : 0,
            leadId: dc.leadId,
            identityId: dc.id,
            messages,
            pinnedMessageIds: new Set<number>(),
            deleted: false,
          });
        }
        let placeCount = 0;
        for (const dj of demoJobs()) {
          const places = dj.places.map((pl) => {
            placeCount += 1;
            return {
              id: pl.id,
              job_id: pl.jobId,
              name: pl.name,
              phone: pl.phone,
              address: pl.address,
              website: null,
              email: null,
              rating: 4.5,
              reviews_count: 12,
              detail_status: pl.detailStatus,
              enrichment_status: pl.enrichmentStatus,
              import_status: pl.importStatus,
              dedup_key: pl.dedupKey,
              source_unit_id: pl.sourceUnitId,
              created_at: pl.at,
            };
          });
          const units = dj.units.map((u) => ({
            id: u.id,
            job_id: u.jobId,
            unit_key: u.unitKey,
            status: u.status,
            attempt_count: u.attemptCount,
            last_error_kind: u.lastErrorKind,
            last_error_message: u.lastErrorMessage,
            updated_at: u.at,
          }));
          this.scraperJobs.push({
            id: dj.id,
            version: 1,
            keyword: dj.keyword,
            location: dj.location,
            status: dj.status,
            stage: dj.stage,
            mode: dj.mode,
            headless: dj.headless,
            businesses_discovered: dj.discovered,
            total_discovered: dj.discovered,
            total_qualified: dj.qualified,
            discovered_count: dj.discovered,
            qualified_count: dj.qualified,
            total_units: dj.totalUnits,
            processed_units: dj.processedUnits,
            failed_units: dj.failedUnits,
            started_at: dj.startedAt,
            created_at: dj.createdAt,
            units,
            places,
          });
        }
        return {
          conversations: this.conversations.length,
          messages: msgCount,
          jobs: this.scraperJobs.length,
          places: placeCount,
          ...this.longConversation(),
        };
      },
      seedZaloAccount: async () => {
        const z = demoZaloAccount();
        if (!this.zaloSeeded) {
          this.zaloSeeded = true;
          this.zaloAccounts.push({
            accountKey: z.zaloUid,
            displayName: z.displayName,
            avatar: null,
            authStatus: z.authStatus,
            authCheckedAt: null,
            authError: null,
            runtimeStatus: "disconnected",
            lastConnectedAt: null,
            lastError: null,
            account_key: z.zaloUid,
            imei: z.imei,
            zalo_uid: z.zaloUid,
            display_name: z.displayName,
            auth_status: z.authStatus,
            runtime_status: "disconnected",
          });
        }
        return { accountKey: z.zaloUid };
      },
    };
  }

  private toInboxRows(): InboxRow[] {
    const out: InboxRow[] = [];
    for (const c of this.conversations) {
      if (c.deleted) continue;
      const last = c.messages[c.messages.length - 1];
      const preview = last?.textContent ?? (last?.contentType === "sticker" ? "[Sticker]" : last?.contentType === "image" ? "[Ảnh]" : null);
      const lead = c.leadId !== null ? this.leads.find((l) => l.id === c.leadId) : undefined;
      const kind = c.kind === "group" ? "group" : c.leadId !== null ? "customer" : "unknown";
      const key =
        kind === "customer"
          ? `lead:${c.leadId}`
          : kind === "group"
            ? `group:${c.id}`
            : `identity:${c.identityId}`;
      const lastInbound = [...c.messages].reverse().find((m) => m.direction === "inbound");
      out.push({
        key,
        kind,
        title: lead?.name ?? c.title,
        leadId: c.leadId,
        identityId: c.identityId,
        conversationId: c.id,
        primaryConversationId: c.id,
        lastMessagePreview: preview,
        lastMessageAt: c.lastMessageAt,
        unreadCount: c.unreadCount,
        channels: [
          {
            channel: c.channel,
            conversationId: c.id,
            accountKey: c.accountKey,
            unreadCount: c.unreadCount,
            lastMessageAt: c.lastMessageAt,
            externalThreadId: c.externalThreadId,
          },
        ],
        replyTargets: [
          {
            conversationId: c.id,
            channel: c.channel,
            accountKey: c.accountKey,
            displayName: lead?.name ?? c.title,
            conversationKind: c.kind,
            lastInboundAt: lastInbound?.occurredAt ?? c.lastMessageAt,
          },
        ],
      });
    }
    return out;
  }

  private filterLeads(q: Record<string, unknown>): LeadRow[] {
    const search = lower(q.search ?? q.search_query ?? "").trim();
    const status = typeof q.status === "string" && q.status !== "" && q.status !== "All" ? q.status : null;
    const owner = typeof q.owner === "string" && q.owner !== "" && q.owner !== "All" ? q.owner : null;
    const categoryId = typeof q.categoryId === "number" ? q.categoryId : typeof q.category_id === "number" ? q.category_id : null;
    const hasEmail = q.hasEmail === true || q.has_email === true;
    const hasPhone = q.hasPhone === true || q.has_phone === true;
    const hasZalo = q.hasZalo === true || q.has_zalo === true;
    const zaloState = typeof q.zalo === "string" && q.zalo !== "" && q.zalo !== "all" ? q.zalo.toLowerCase() : null;
    const zaloFilter = typeof q.zaloFilter === "string" ? q.zaloFilter : typeof q.zalo_filter === "string" ? q.zalo_filter : null;
    const minValue = typeof q.minValue === "number" ? q.minValue : typeof q.min_value === "number" ? q.min_value : null;
    const maxValue = typeof q.maxValue === "number" ? q.maxValue : typeof q.max_value === "number" ? q.max_value : null;

    let rows = this.leads.filter((l) => {
      if (search !== "") {
        const hay = `${l.name} ${l.company} ${l.email ?? ""} ${l.phone ?? ""} ${l.about ?? ""} ${l.owner}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      if (status !== null && l.status !== status) return false;
      if (owner !== null && l.owner !== owner) return false;
      if (categoryId !== null) {
        const cats = this.leadCategories.get(l.id);
        if (!cats || !cats.has(categoryId)) return false;
      }
      if (hasEmail && (!l.email || l.email.trim() === "")) return false;
      if (hasPhone && (!l.phone || l.phone.trim() === "")) return false;
      if (hasZalo && l.has_zalo !== 1) return false;
      if (zaloState === "verified" && l.has_zalo !== 1) return false;
      if (zaloState === "no_zalo" && l.has_zalo !== 0) return false;
      if (zaloState === "unchecked" && l.has_zalo !== null) return false;
      if (zaloFilter === "has_zalo" && l.has_zalo !== 1) return false;
      if (zaloFilter === "reached" && l.zalo_reached !== 1) return false;
      if (zaloFilter === "unreached" && l.zalo_reached !== 0) return false;
      if (minValue !== null && l.value < minValue) return false;
      if (maxValue !== null && l.value > maxValue) return false;
      return true;
    });

    const sort = typeof q.sort === "string" ? q.sort : "recent";
    const reverse = q.reverse === true;
    rows = [...rows].sort((a, b) => {
      let cmp = 0;
      if (sort === "name") cmp = a.name.localeCompare(b.name);
      else if (sort === "value") cmp = b.value - a.value;
      else if (sort === "company") cmp = a.company.localeCompare(b.company);
      else cmp = b.id - a.id;
      return reverse ? -cmp : cmp;
    });
    return rows;
  }

  private paginate<T>(rows: T[], cursor: unknown, limit: unknown): { items: T[]; total: number; nextCursor: string | null } {
    const size = typeof limit === "number" && limit > 0 ? Math.min(Math.trunc(limit), 200) : 50;
    const offset = typeof cursor === "string" && cursor !== "" ? Number(cursor) || 0 : typeof cursor === "number" ? cursor : 0;
    const items = rows.slice(offset, offset + size);
    const nextCursor = offset + size < rows.length ? String(offset + size) : null;
    return { items, total: rows.length, nextCursor };
  }

  dispatch(key: string, args: unknown[]): unknown {
    switch (key) {
      // ---- Engine direct calls ----
      case "Engine.license.status":
      case "Engine.license.refresh":
        return {
          configured: false,
          verified: false,
          hardware: { hardware_id: "TEST-HWID", hostname: "test", os_info: "linux" },
          user: null,
          verification: null,
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "Engine.license.plans":
        return { plans: [], fallback: true };
      case "Engine.importLeads.inspectFile": {
        const a = asObj(args[0]);
        return {
          file_type: "csv",
          sheets: [],
          selected_sheet: null,
          headers: ["Tên", "Công ty", "SĐT"],
          sample_rows: [["Mẫu", "Test", "0901"]],
          total_rows_estimate: 1,
          file_path: a.file_path,
        };
      }
      case "Engine.importLeads.execute":
        return { total_rows: 0, inserted: 0, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
      case "Engine.importLeads.discardFile":
        return null;

      // ---- Leads ----
      case "Leads.page": {
        const [query, cursor, limit] = args;
        return this.paginate(this.filterLeads(asObj(query)), cursor, limit);
      }
      case "Leads.details": {
        const id = Number(args[0]);
        const found = this.leads.find((l) => l.id === id);
        if (!found) throw new CoreError("not_found", `Lead ${id} not found`);
        return { ...found, categories: this.leadCategoriesList(id) };
      }
      case "Leads.add": {
        const input = asObj(args[0]);
        const name = normStr(input.name);
        if (name === "") throw new CoreError("invalid_request", "Tên khách không được để trống");
        const id = this.nextLeadId++;
        const now = nowIso();
        const row: LeadRow = {
          id,
          name,
          company: normStr(input.company),
          status: normStr(input.status) || "New",
          value: typeof input.value === "number" && Number.isFinite(input.value) ? input.value : 0,
          last_activity: now,
          owner: normStr(input.owner) || "Unassigned",
          email: typeof input.email === "string" && input.email.trim() !== "" ? input.email.trim() : null,
          phone: typeof input.phone === "string" && input.phone.trim() !== "" ? input.phone.trim() : null,
          about: typeof input.about === "string" && input.about.trim() !== "" ? input.about.trim() : null,
          address: typeof input.address === "string" && input.address.trim() !== "" ? input.address.trim() : null,
          has_zalo: typeof input.has_zalo === "number" ? input.has_zalo : null,
          zalo_status: typeof input.zalo_status === "string" ? input.zalo_status : "UNTESTED",
          zalo_reached: typeof input.zalo_reached === "number" ? input.zalo_reached : 0,
          zalo_uid: typeof input.zalo_uid === "string" ? input.zalo_uid : null,
          created_at: now,
        };
        this.leads.push(row);
        return id;
      }
      case "Leads.updateStatus": {
        const id = Number(args[0]);
        const status = normStr(args[1]);
        const found = this.leads.find((l) => l.id === id);
        if (!found) throw new CoreError("not_found", `Lead ${id} not found`);
        found.status = status;
        found.last_activity = nowIso();
        return null;
      }
      case "Leads.owners":
        return [...new Set(this.leads.map((l) => l.owner).filter((o) => o !== ""))].sort();
      case "Leads.byIds": {
        const ids = Array.isArray(args[0]) ? args[0].map(Number) : [];
        const items: LeadRow[] = [];
        const missing: number[] = [];
        for (const id of ids) {
          const l = this.leads.find((x) => x.id === id);
          if (l) items.push(l);
          else missing.push(id);
        }
        return { items, missing };
      }

      // ---- LeadsMore ----
      case "LeadsMore.list":
        return [...this.leads];
      case "LeadsMore.update": {
        const input = asObj(args[0]);
        const id = Number(input.id);
        const found = this.leads.find((l) => l.id === id);
        if (!found) throw new CoreError("not_found", `Lead ${id} not found`);
        if (typeof input.name === "string") found.name = input.name.trim();
        if (typeof input.company === "string") found.company = input.company.trim();
        if (typeof input.status === "string") found.status = input.status;
        if (typeof input.value === "number") found.value = input.value;
        if (typeof input.owner === "string") found.owner = input.owner.trim();
        if ("email" in input) found.email = typeof input.email === "string" && input.email.trim() !== "" ? input.email.trim() : null;
        if ("phone" in input) found.phone = typeof input.phone === "string" && input.phone.trim() !== "" ? input.phone.trim() : null;
        if ("about" in input) found.about = typeof input.about === "string" && input.about.trim() !== "" ? input.about.trim() : null;
        if ("address" in input) found.address = typeof input.address === "string" && input.address.trim() !== "" ? input.address.trim() : null;
        found.last_activity = nowIso();
        return null;
      }
      case "LeadsMore.delete": {
        const id = Number(args[0]);
        this.leads = this.leads.filter((l) => l.id !== id);
        this.deals = this.deals.filter((d) => d.lead_id !== id);
        this.activities = this.activities.filter((a) => a.lead_id !== id);
        this.leadCategories.delete(id);
        return null;
      }
      case "LeadsMore.activities": {
        const leadId = Number(args[0]);
        return this.activities.filter((a) => a.lead_id === leadId).slice().reverse();
      }
      case "LeadsMore.recentActivities": {
        const limit = typeof args[0] === "number" && args[0] > 0 ? args[0] : 50;
        return this.activities.slice().reverse().slice(0, limit);
      }
      case "LeadsMore.addActivity": {
        const input = asObj(args[0]);
        const leadId = Number(input.lead_id ?? input.leadId);
        const id = this.nextActivityId++;
        const row: ActivityRow = {
          id,
          lead_id: leadId,
          lead_name: this.leadName(leadId),
          activity_type: normStr(input.activity_type ?? input.activityType) || "Note",
          content: normStr(input.content),
          created_at: nowIso(),
          performed_by: normStr(input.performed_by ?? input.performedBy) || "User",
        };
        this.activities.push(row);
        return id;
      }
      case "LeadsMore.outreachPage": {
        const [rawFilters, cursor, limit] = args;
        const f = asObj(rawFilters);
        const ch = typeof f.channel === "string" ? f.channel.trim().toLowerCase() : "";
        if (ch !== "" && !["zalo", "email", "whatsapp"].includes(ch)) {
          throw new CoreError("invalid_request", `Unsupported outreach channel: ${ch}`);
        }
        return this.paginate(this.filterLeads(f), cursor, limit);
      }
      case "LeadsMore.outreachIds": {
        const [filters, excluded] = args;
        const skip = new Set(Array.isArray(excluded) ? excluded.map(Number) : []);
        return this.filterLeads(asObj(filters))
          .map((l) => l.id)
          .filter((id) => !skip.has(id));
      }

      // ---- Deals ----
      case "Deals.list": {
        const leadId = args[0] !== undefined && args[0] !== null ? Number(args[0]) : null;
        return (leadId !== null ? this.deals.filter((d) => d.lead_id === leadId) : this.deals).map((d) => ({
          ...d,
          lead_name: this.leadName(d.lead_id),
        }));
      }
      case "Deals.create": {
        const input = asObj(args[0]);
        const title = normStr(input.title);
        if (title === "") throw new CoreError("invalid_request", "Tiêu đề deal không được để trống");
        const leadId = Number(input.lead_id ?? input.leadId ?? 1);
        const id = this.nextDealId++;
        const row: DealRow = {
          id,
          lead_id: leadId,
          lead_name: this.leadName(leadId),
          title,
          value: typeof input.value === "number" && Number.isFinite(input.value) ? input.value : 0,
          currency: normStr(input.currency) || this.currency.base_currency || "VND",
          stage: normStr(input.stage) || "Prospecting",
          created_at: nowIso(),
        };
        this.deals.push(row);
        return row;
      }
      case "Deals.updateStage": {
        const id = Number(args[0]);
        const stage = normStr(args[1]);
        const found = this.deals.find((d) => d.id === id);
        if (!found) throw new CoreError("not_found", `Deal ${id} not found`);
        found.stage = stage;
        return null;
      }
      case "Deals.delete": {
        const id = Number(args[0]);
        this.deals = this.deals.filter((d) => d.id !== id);
        return null;
      }

      // ---- Categories ----
      case "Categories.list":
        return this.categories.map((c) => {
          let count = 0;
          for (const set of this.leadCategories.values()) if (set.has(c.id)) count += 1;
          return { ...c, lead_count: count };
        });
      case "Categories.create": {
        const name = normStr(args[0]);
        if (name === "") throw new CoreError("invalid_request", "Tên danh mục không được để trống");
        if (this.categories.some((c) => c.name.toLowerCase() === name.toLowerCase())) {
          throw new CoreError("conflict", "Danh mục đã tồn tại");
        }
        const id = this.nextCategoryId++;
        this.categories.push({ id, name, created_at: nowIso() });
        return id;
      }
      case "Categories.delete": {
        const id = Number(args[0]);
        this.categories = this.categories.filter((c) => c.id !== id);
        for (const set of this.leadCategories.values()) set.delete(id);
        return null;
      }
      case "Categories.forLead": {
        const leadId = Number(args[0]);
        return this.leadCategoriesList(leadId);
      }
      case "Categories.addLeads": {
        const [leadIds, categoryId] = args;
        const cid = Number(categoryId);
        for (const raw of Array.isArray(leadIds) ? leadIds : []) {
          const lid = Number(raw);
          let set = this.leadCategories.get(lid);
          if (!set) {
            set = new Set<number>();
            this.leadCategories.set(lid, set);
          }
          set.add(cid);
        }
        return null;
      }
      case "Categories.removeLeads": {
        const [leadIds, categoryId] = args;
        const cid = Number(categoryId);
        for (const raw of Array.isArray(leadIds) ? leadIds : []) {
          this.leadCategories.get(Number(raw))?.delete(cid);
        }
        return null;
      }
      case "Categories.leads": {
        const cid = Number(args[0]);
        return this.leads.filter((l) => this.leadCategories.get(l.id)?.has(cid));
      }

      // ---- Conversations & ConversationActions & ConversationNetwork ----
      case "Conversations.inboxPage": {
        const [rawQuery, cursor, limit] = args;
        const parsed = parseInboxQuery(rawQuery ?? {});
        return pageInbox(this.toInboxRows(), parsed, typeof cursor === "string" ? cursor : null, typeof limit === "number" ? limit : 50);
      }
      case "Conversations.inboxCounts":
        return inboxCounts(
          this.toInboxRows(),
          typeof args[0] === "string" ? args[0] : null,
          parseChannelSelection(args[1]),
          parseAccountIds(args[2]),
        );
      case "Conversations.timeline": {
        const id = Number(args[0]);
        const c = this.conversations.find((x) => x.id === id && !x.deleted);
        const items = c ? [...c.messages] : [];
        return { items, messages: items, nextCursor: null, hasMore: false };
      }
      case "Conversations.markRead": {
        const id = Number(args[0]);
        const c = this.conversations.find((x) => x.id === id);
        if (c) c.unreadCount = 0;
        return null;
      }
      case "Conversations.directChatAccounts":
        return [...this.directAccounts];

      case "ConversationActions.contactTimeline": {
        const isObj = args[0] !== null && typeof args[0] === "object";
        const a = isObj ? asObj(args[0]) : {};
        const leadId = Number(isObj ? (a.leadId ?? a.lead_id) : args[0]);
        const channelsArg = isObj ? a.channels : args[1];
        const channelList = Array.isArray(channelsArg) && channelsArg.length > 0 ? channelsArg.map(String) : null;
        const singleChannel = typeof a.channel === "string" && a.channel !== "" ? a.channel : null;
        const matching = this.conversations.filter(
          (c) =>
            !c.deleted &&
            c.leadId === leadId &&
            (channelList === null || channelList.includes(c.channel)) &&
            (singleChannel === null || c.channel === singleChannel),
        );
        const items = matching.flatMap((c) => c.messages).sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
        return {
          leadId,
          items,
          messages: items,
          conversations: matching.map((c) => ({ id: c.id, channel: c.channel, title: c.title })),
          nextCursor: null,
          hasMore: false,
        };
      }
      case "ConversationActions.identityTimeline": {
        const isObj = args[0] !== null && typeof args[0] === "object";
        const a = isObj ? asObj(args[0]) : {};
        const identityId = Number(isObj ? (a.identityId ?? a.identity_id) : args[0]);
        const matching = this.conversations.filter((c) => !c.deleted && c.identityId === identityId);
        const items = matching.flatMap((c) => c.messages).sort((x, y) => x.occurredAt.localeCompare(y.occurredAt));
        return { identityId, items, messages: items, nextCursor: null, hasMore: false };
      }
      case "ConversationActions.sendMessage": {
        const req = asObj(args[0]);
        const convId = Number(req.conversationId ?? req.conversation_id);
        const c = this.conversations.find((x) => x.id === convId);
        const id = this.nextMsgId++;
        const now = nowIso();
        const emailContent: Record<string, unknown> = {};
        if (typeof req.subject === "string" && req.subject.trim() !== "") emailContent.subject = req.subject.trim();
        if (typeof req.cc === "string" && req.cc.trim() !== "") emailContent.cc = req.cc.trim();
        const msg: MessageRow = {
          id,
          conversationId: convId,
          providerMessageId: `out-${id}`,
          channel: typeof req.channel === "string" && req.channel !== "" ? req.channel : (c?.channel ?? "zalo"),
          direction: "outbound",
          contentType: typeof req.contentType === "string" ? req.contentType : "text",
          textContent: typeof req.text === "string" ? req.text : typeof req.textContent === "string" ? req.textContent : null,
          ...(Object.keys(emailContent).length > 0 ? { content: emailContent } : {}),
          mediaUrl: null,
          occurredAt: now,
          status: "sent",
          senderName: "Bạn",
          senderIdentity: null,
          senderExternalId: null,
          attachments: [],
          reactions: [],
        };
        if (c) {
          c.messages.push(msg);
          c.lastMessageAt = now;
        }
        return msg;
      }
      case "ConversationActions.sendBatch": {
        const req = asObj(args[0]);
        const items = Array.isArray(req.items) ? req.items : (Array.isArray(req.parts) ? req.parts : []);
        return items.map((item) => this.dispatch("ConversationActions.sendMessage", [{ ...req, ...asObj(item) }]));
      }
      case "ConversationActions.linkIdentity": {
        const req = asObj(args[0]);
        const identityId = Number(req.identityId ?? req.identity_id);
        const leadId = Number(req.leadId ?? req.lead_id);
        for (const c of this.conversations) if (c.identityId === identityId) c.leadId = leadId;
        return null;
      }
      case "ConversationActions.unlinkIdentity": {
        const req = asObj(args[0]);
        const identityId = Number(req.identityId ?? req.identity_id);
        for (const c of this.conversations) if (c.identityId === identityId) c.leadId = null;
        return null;
      }
      case "ConversationActions.unlinkLead": {
        const req = asObj(args[0]);
        const leadId = Number(req.leadId ?? req.lead_id);
        const convId = req.conversationId !== undefined ? Number(req.conversationId) : null;
        for (const c of this.conversations) {
          if (c.leadId === leadId && (convId === null || c.id === convId)) c.leadId = null;
        }
        return null;
      }
      case "ConversationActions.relinkLead": {
        const req = asObj(args[0]);
        const fromLead = Number(req.sourceLeadId ?? req.fromLeadId ?? req.leadId);
        const toLead = Number(req.targetLeadId ?? req.toLeadId);
        for (const c of this.conversations) if (c.leadId === fromLead) c.leadId = toLead;
        return null;
      }
      case "ConversationActions.deleteConversation": {
        const req = asObj(args[0]);
        const convId = Number(req.conversationId ?? req.conversation_id ?? args[0]);
        const c = this.conversations.find((x) => x.id === convId);
        if (c) c.deleted = true;
        return null;
      }
      case "ConversationActions.pinMessage": {
        const req = asObj(args[0]);
        const convId = Number(req.conversationId ?? req.conversation_id);
        const msgId = Number(req.messageId ?? req.message_id);
        const c = this.conversations.find((x) => x.id === convId);
        if (c) c.pinnedMessageIds.add(msgId);
        return { conversationId: convId, messageId: msgId, pinnedAt: nowIso() };
      }
      case "ConversationActions.unpinMessage": {
        const req = asObj(args[0]);
        const convId = Number(req.conversationId ?? req.conversation_id);
        const msgId = Number(req.messageId ?? req.message_id);
        const c = this.conversations.find((x) => x.id === convId);
        if (c) c.pinnedMessageIds.delete(msgId);
        return null;
      }
      case "ConversationActions.pinnedMessages": {
        const req = asObj(args[0]);
        const convId = Number(req.conversationId ?? req.conversation_id ?? args[0]);
        const c = this.conversations.find((x) => x.id === convId);
        if (!c) return [];
        return [...c.pinnedMessageIds].map((messageId) => {
          const m = c.messages.find((x) => x.id === messageId);
          return {
            conversationId: convId,
            messageId,
            textContent: m?.textContent ?? "",
            pinnedAt: m?.occurredAt ?? nowIso(),
          };
        });
      }
      case "ConversationActions.quickTemplates": {
        const req = asObj(args[0]);
        const includeInactive = req.includeInactive === true;
        const cat = typeof req.category === "string" && req.category !== "" ? req.category : null;
        return this.quickTemplates.filter(
          (t) => (includeInactive || t.isActive) && (cat === null || t.category === cat),
        );
      }
      case "ConversationActions.createQuickTemplate": {
        const req = asObj(args[0]);
        const shortcut = normStr(req.shortcut);
        const title = normStr(req.title);
        const bodyText = normStr(req.bodyText ?? req.content);
        if (shortcut === "" || title === "" || bodyText === "") {
          throw new CoreError("invalid_request", "Thiếu thông tin mẫu trả lời nhanh");
        }
        if (this.quickTemplates.some((t) => t.shortcut.toLowerCase() === shortcut.toLowerCase())) {
          throw new CoreError("conflict", "Shortcut already in use by another template");
        }
        const now = nowIso();
        const row: QuickTemplateRow = {
          id: this.nextQuickId++,
          shortcut,
          title,
          bodyText,
          category: typeof req.category === "string" && req.category.trim() !== "" ? req.category.trim() : null,
          isActive: true,
          usageCount: 0,
          createdAt: now,
          updatedAt: now,
        };
        this.quickTemplates.push(row);
        return row;
      }
      case "ConversationActions.updateQuickTemplate": {
        const req = asObj(args[0]);
        const id = Number(req.id);
        const row = this.quickTemplates.find((t) => t.id === id);
        if (!row) throw new CoreError("not_found", "Template not found");
        if (typeof req.shortcut === "string") row.shortcut = req.shortcut.trim();
        if (typeof req.title === "string") row.title = req.title.trim();
        if (typeof req.bodyText === "string" || typeof req.content === "string") {
          row.bodyText = normStr(req.bodyText ?? req.content);
        }
        if ("category" in req) row.category = typeof req.category === "string" && req.category.trim() !== "" ? req.category.trim() : null;
        if (typeof req.isActive === "boolean") row.isActive = req.isActive;
        row.updatedAt = nowIso();
        return row;
      }
      case "ConversationActions.deleteQuickTemplate": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? args[0]);
        this.quickTemplates = this.quickTemplates.filter((t) => t.id !== id);
        return null;
      }
      case "ConversationActions.markQuickTemplateUsed": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? args[0]);
        const row = this.quickTemplates.find((t) => t.id === id);
        if (row) row.usageCount += 1;
        return null;
      }

      case "ConversationNetwork.groupMembers":
        return [];
      case "ConversationNetwork.whatsappAccounts":
        return [...this.whatsappAccounts];
      case "ConversationNetwork.startDirect": {
        const req = asObj(args[0]);
        const id = this.nextConvId++;
        const now = nowIso();
        const initialText = normStr(req.initialMessage ?? req.text);
        const ch = normStr(req.channel) || (this.emailAccounts.some((e) => e.channelAccountId === Number(req.channelAccountId ?? 0)) ? "email" : "zalo");
        const targetAddr = normStr(req.target ?? req.phoneOrExternalId ?? req.phone ?? `direct-${id}`);
        const emailContent: Record<string, unknown> = {};
        if (typeof req.subject === "string" && req.subject.trim() !== "") emailContent.subject = req.subject.trim();
        if (typeof req.cc === "string" && req.cc.trim() !== "") emailContent.cc = req.cc.trim();
        if (ch === "email") emailContent.to = targetAddr;
        const msgId = this.nextMsgId++;
        const firstMsg: MessageRow = {
          id: msgId,
          conversationId: id,
          providerMessageId: `direct-${msgId}`,
          channel: ch,
          direction: "outbound",
          contentType: "text",
          textContent: initialText || null,
          ...(Object.keys(emailContent).length > 0 ? { content: emailContent } : {}),
          mediaUrl: null,
          occurredAt: now,
          status: "queued",
          senderName: "Bạn",
          senderIdentity: null,
          senderExternalId: null,
          attachments: [],
          reactions: [],
        };
        const conv: ConversationRecord = {
          id,
          channel: ch,
          channelAccountId: Number(req.channelAccountId ?? 1),
          accountKey: ch === "email" ? `email:${targetAddr.toLowerCase()}` : DEMO_ACCOUNT.key,
          externalThreadId: targetAddr,
          title: normStr(req.displayName ?? req.target ?? req.phoneOrExternalId ?? req.phone ?? `Chat #${id}`),
          kind: ch === "email" ? "email_thread" : "direct",
          status: "active",
          lastMessageAt: now,
          unreadCount: 0,
          leadId: typeof req.leadId === "number" ? req.leadId : null,
          identityId: id,
          messages: initialText !== "" ? [firstMsg] : [],
          pinnedMessageIds: new Set<number>(),
          deleted: false,
        };
        this.conversations.push(conv);
        return firstMsg;
      }
      case "ConversationNetwork.whatsappQrImage": {
        const text = normStr(args[0]);
        if (text === "") throw new CoreError("invalid_request", "QR content must not be empty");
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
      }
      case "ConversationNetwork.startWhatsappQr":
      case "ConversationNetwork.cancelWhatsappQr":
      case "ConversationNetwork.disconnectWhatsappAccount":
      case "ConversationNetwork.cancelTelegramLogin":
      case "ConversationNetwork.setReaction":
      case "ConversationNetwork.recallMessage":
      case "ConversationNetwork.forwardMessage":
      case "ConversationNetwork.syncZaloGroupHistory":
      case "ConversationNetwork.deepScanGroupMembers":
      case "ConversationNetwork.importGroupMembers":
      case "ConversationNetwork.discardStagedAttachment":
        return null;
      case "ConversationNetwork.startTelegramQr":
      case "ConversationNetwork.startTelegramPhone":
        return { attemptId: normStr(args[0]), phase: "connecting" };
      case "ConversationNetwork.submitTelegramCode":
      case "ConversationNetwork.submitTelegramPassword":
        return { attemptId: normStr(args[0]), phase: "verifying" };
      case "ConversationNetwork.migrateTelegramDb":
        return { status: "already" };
      case "Zalo.syncGroupHistory":
        // RS #422: the worker had nothing older to add (tests that care override it).
        return { added: 0, nextCursor: null, hasMore: false };
      case "ConversationNetwork.searchStickers":
      case "ConversationNetwork.pickAndStageAttachments":
        return [];
      case "ConversationNetwork.stickerDetail":
      case "ConversationNetwork.attachmentMediaDataUrl":
      case "ConversationNetwork.attachmentThumbnail": // RS #454: no worker in a headless test -> bubbles fall back to the old path
      case "ConversationNetwork.downloadAttachment":
      case "ConversationNetwork.stageFromAttachment": // RS #525: staged by the media worker; headless tests have none
      case "ConversationNetwork.readStagedImageDataUrl":
      case "ConversationNetwork.stageClipboardImageFromSystem":
        return null;

      // ---- Templates ----
      case "Templates.list": {
        const f = asObj(args[0]);
        const channel = typeof f.channel === "string" && f.channel !== "" ? f.channel : null;
        const folderId = typeof f.folder_id === "number" ? f.folder_id : null;
        const unfiled = f.unfiled === true;
        const stage = typeof f.stage === "string" && f.stage !== "" ? f.stage : null;
        const q = lower(f.search_query ?? "").trim();
        const tag = typeof f.tag === "string" && f.tag !== "" ? f.tag : null;
        return this.templates.filter((t) => {
          if (channel !== null && t.channel !== channel) return false;
          if (unfiled && t.folder_id !== null) return false;
          if (!unfiled && folderId !== null && t.folder_id !== folderId) return false;
          if (stage !== null && t.stage !== stage) return false;
          if (q !== "" && !`${t.name} ${t.subject ?? ""} ${t.content}`.toLowerCase().includes(q)) return false;
          if (tag !== null) {
            try {
              const tags = JSON.parse(t.tags_json) as unknown[];
              if (!Array.isArray(tags) || !tags.includes(tag)) return false;
            } catch {
              return false;
            }
          }
          return true;
        });
      }
      case "Templates.createTemplate": {
        const input = asObj(args[0]);
        const name = normStr(input.name);
        if (name === "") throw new CoreError("invalid_request", "Tên mẫu không được để trống");
        const id = this.nextTemplateId++;
        const now = nowIso();
        this.templates.push({
          id,
          folder_id: typeof input.folder_id === "number" ? input.folder_id : null,
          name,
          channel: normStr(input.channel) || "all",
          stage: normStr(input.stage) || "first_touch",
          subject: typeof input.subject === "string" && input.subject.trim() !== "" ? input.subject.trim() : null,
          content: typeof input.content === "string" ? input.content : "",
          media_url: typeof input.media_url === "string" ? input.media_url : null,
          ai_prompt: typeof input.ai_prompt === "string" ? input.ai_prompt : null,
          tags_json: typeof input.tags_json === "string" ? input.tags_json : "[]",
          usage_count: 0,
          created_at: now,
          updated_at: now,
        });
        return id;
      }
      case "Templates.updateTemplate": {
        const input = asObj(args[0]);
        const id = Number(input.id);
        const found = this.templates.find((t) => t.id === id);
        if (!found) throw new CoreError("not_found", `Template ${id} not found`);
        if ("folder_id" in input) found.folder_id = typeof input.folder_id === "number" ? input.folder_id : null;
        if (typeof input.name === "string") found.name = input.name.trim();
        if (typeof input.channel === "string") found.channel = input.channel;
        if (typeof input.stage === "string") found.stage = input.stage;
        if ("subject" in input) found.subject = typeof input.subject === "string" ? input.subject : null;
        if (typeof input.content === "string") found.content = input.content;
        if ("media_url" in input) found.media_url = typeof input.media_url === "string" ? input.media_url : null;
        if ("ai_prompt" in input) found.ai_prompt = typeof input.ai_prompt === "string" ? input.ai_prompt : null;
        if (typeof input.tags_json === "string") found.tags_json = input.tags_json;
        found.updated_at = nowIso();
        return null;
      }
      case "Templates.deleteTemplate": {
        const id = Number(args[0]);
        this.templates = this.templates.filter((t) => t.id !== id);
        return null;
      }
      case "Templates.incrementUsage": {
        const id = Number(args[0]);
        const found = this.templates.find((t) => t.id === id);
        if (found) found.usage_count += 1;
        return null;
      }
      case "Templates.folders":
        return [...this.folders];
      case "Templates.createFolder": {
        const name = normStr(args[0]);
        const color = typeof args[1] === "string" && args[1] !== "" ? args[1] : "#6366f1";
        if (name === "") throw new CoreError("invalid_request", "Tên thư mục không được để trống");
        const id = this.nextFolderId++;
        this.folders.push({ id, name, color, created_at: nowIso() });
        return id;
      }
      case "Templates.deleteFolder": {
        const id = Number(args[0]);
        this.folders = this.folders.filter((f) => f.id !== id);
        for (const t of this.templates) if (t.folder_id === id) t.folder_id = null;
        return null;
      }
      case "Templates.emailTemplates":
        return [...this.emailTemplates];
      case "Templates.createEmailTemplate": {
        const [name, subject, content] = args;
        const id = this.nextEmailTemplateId++;
        this.emailTemplates.push({
          id,
          name: normStr(name),
          subject: normStr(subject),
          content: typeof content === "string" ? content : "",
          created_at: nowIso(),
        });
        return id;
      }
      case "Templates.updateEmailTemplate": {
        const [id, name, subject, content] = args;
        const found = this.emailTemplates.find((t) => t.id === Number(id));
        if (!found) throw new CoreError("not_found", `Email template ${String(id)} not found`);
        found.name = normStr(name);
        found.subject = normStr(subject);
        found.content = typeof content === "string" ? content : "";
        return null;
      }
      case "Templates.deleteEmailTemplate": {
        const id = Number(args[0]);
        this.emailTemplates = this.emailTemplates.filter((t) => t.id !== id);
        return null;
      }
      case "Templates.smtpAccounts":
        return [...this.smtpServers];
      case "Templates.saveSmtpServer": {
        const input = asObj(args[0]);
        const existingId = typeof input.id === "number" ? input.id : null;
        const id = existingId ?? this.nextSmtpId++;
        const row: SmtpServerRow = {
          id,
          name: normStr(input.name) || "SMTP",
          host: normStr(input.host),
          port: typeof input.port === "number" ? input.port : 587,
          username: normStr(input.username),
          from_email: normStr(input.from_email),
          from_name: typeof input.from_name === "string" ? input.from_name : null,
          security: normStr(input.security) || "starttls",
          created_at: nowIso(),
        };
        const idx = this.smtpServers.findIndex((s) => s.id === id);
        if (idx >= 0) this.smtpServers[idx] = row;
        else this.smtpServers.push(row);
        return id;
      }
      case "Templates.deleteSmtpServer": {
        const id = Number(args[0]);
        this.smtpServers = this.smtpServers.filter((s) => s.id !== id);
        return null;
      }
      case "Templates.testSmtpConnection":
        return { ok: true };

      // ---- Campaigns ----
      case "Campaigns.outreachTemplates":
        return [...this.outreachTemplates];
      case "Campaigns.createOutreachTemplate": {
        const [name, content, imageUrl] = args;
        const id = this.nextOutreachTemplateId++;
        this.outreachTemplates.push({
          id,
          name: normStr(name),
          content: typeof content === "string" ? content : "",
          image_url: typeof imageUrl === "string" ? imageUrl : null,
          created_at: nowIso(),
        });
        return id;
      }
      case "Campaigns.updateOutreachTemplate": {
        const [id, name, content, imageUrl] = args;
        const found = this.outreachTemplates.find((t) => t.id === Number(id));
        if (found) {
          found.name = normStr(name);
          found.content = typeof content === "string" ? content : "";
          found.image_url = typeof imageUrl === "string" ? imageUrl : null;
        }
        return null;
      }
      case "Campaigns.deleteOutreachTemplate": {
        const id = Number(args[0]);
        this.outreachTemplates = this.outreachTemplates.filter((t) => t.id !== id);
        return null;
      }
      case "Campaigns.whatsappCampaigns":
        return this.waCampaigns.map(({ recipients: _r, ...rest }) => rest);
      case "Campaigns.whatsappCampaign": {
        const id = Number(args[0]);
        const found = this.waCampaigns.find((c) => c.id === id);
        if (!found) throw new CoreError("not_found", `WhatsApp campaign ${id} not found`);
        const { recipients: _r, ...rest } = found;
        return rest;
      }
      case "Campaigns.createWhatsappCampaign": {
        const req = asObj(args[0]);
        const name = normStr(req.name);
        if (name === "") throw new CoreError("invalid_request", "Tên chiến dịch không được để trống");
        const id = this.nextWaCampaignId++;
        const now = nowIso();
        const assigned = Array.isArray(req.assigned_account_ids)
          ? req.assigned_account_ids.map(Number)
          : [];
        this.waCampaigns.push({
          id,
          name,
          status: "draft",
          template_id: typeof req.template_id === "number" ? req.template_id : null,
          assigned_account_ids: assigned,
          rotation_strategy: req.rotation_strategy === "sticky" ? "sticky" : "round_robin",
          pause_reason: typeof req.pause_reason === "string" ? req.pause_reason : null,
          rate_limit_min_delay_secs: typeof req.rate_limit_min_delay_secs === "number" ? req.rate_limit_min_delay_secs : 10,
          rate_limit_max_delay_secs: typeof req.rate_limit_max_delay_secs === "number" ? req.rate_limit_max_delay_secs : 30,
          burst_limit_per_batch: typeof req.burst_limit_per_batch === "number" ? req.burst_limit_per_batch : 10,
          burst_pause_secs: typeof req.burst_pause_secs === "number" ? req.burst_pause_secs : 60,
          quiet_hours_enabled: req.quiet_hours_enabled === true,
          quiet_hours_start: typeof req.quiet_hours_start === "string" ? req.quiet_hours_start : "22:00",
          quiet_hours_end: typeof req.quiet_hours_end === "string" ? req.quiet_hours_end : "07:00",
          timezone: typeof req.timezone === "string" ? req.timezone : "Asia/Ho_Chi_Minh",
          total_recipients: 0,
          sent_count: 0,
          delivered_count: 0,
          read_count: 0,
          failed_count: 0,
          skipped_count: 0,
          created_at: now,
          updated_at: now,
          recipients: [],
        });
        return id;
      }
      case "Campaigns.populateWhatsappCampaignRecipients": {
        const [campaignId, rawItems, fallbackTemplate] = args;
        const c = this.waCampaigns.find((x) => x.id === Number(campaignId));
        if (!c) throw new CoreError("not_found", `WhatsApp campaign ${String(campaignId)} not found`);
        let added = 0;
        const seen = new Set(c.recipients.map((r) => r.recipient_phone_e164));
        for (const raw of Array.isArray(rawItems) ? rawItems : []) {
          let leadId: number | null = null;
          let phoneRaw = "";
          let tpl = typeof fallbackTemplate === "string" ? fallbackTemplate : "";
          let vars: Record<string, string> = {};
          if (typeof raw === "number") {
            const lead = this.leads.find((l) => l.id === raw);
            if (!lead) continue;
            leadId = lead.id;
            phoneRaw = lead.phone ?? "";
            vars = { name: lead.name };
          } else {
            const obj = asObj(raw);
            leadId = typeof obj.lead_id === "number" ? obj.lead_id : null;
            phoneRaw = normStr(obj.recipient_phone_raw ?? obj.phone);
            if (typeof obj.template === "string") tpl = obj.template;
            if (obj.lead_vars && typeof obj.lead_vars === "object") {
              vars = obj.lead_vars as Record<string, string>;
            }
          }
          const digits = phoneRaw.replace(/\D/gu, "");
          const e164 = digits.startsWith("0") ? `84${digits.slice(1)}` : digits;
          if (e164 === "" || seen.has(e164)) continue;
          seen.add(e164);
          let rendered = tpl;
          for (const [k, v] of Object.entries(vars)) {
            rendered = rendered.replaceAll(`[${k}]`, v).replaceAll(`{{${k}}}`, v);
          }
          c.recipients.push({
            id: this.nextRecipientId++,
            campaign_id: c.id,
            lead_id: leadId,
            recipient_phone_raw: phoneRaw,
            recipient_phone_e164: e164,
            status: "pending",
            skip_reason: null,
            rendered_text: rendered || null,
            attempt_count: 0,
            last_error: null,
          });
          added += 1;
        }
        c.total_recipients = c.recipients.length;
        return added;
      }
      case "Campaigns.whatsappCampaignRecipients": {
        const [campaignId, limit, offset] = args;
        const c = this.waCampaigns.find((x) => x.id === Number(campaignId));
        if (!c) return [];
        const start = typeof offset === "number" && offset > 0 ? offset : 0;
        const end = typeof limit === "number" && limit > 0 ? start + limit : undefined;
        return c.recipients.slice(start, end);
      }
      case "Campaigns.startWhatsappCampaign": {
        const c = this.waCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "running";
        return null;
      }
      case "Campaigns.pauseWhatsappCampaign": {
        const c = this.waCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "paused";
        return null;
      }
      case "Campaigns.resumeWhatsappCampaign": {
        const c = this.waCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "queued";
        return null;
      }
      case "Campaigns.cancelWhatsappCampaign": {
        const c = this.waCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "cancelled";
        return null;
      }
      case "Campaigns.startZaloOutreach":
      case "Campaigns.sendEmailOutreach":
        return null;

      case "Campaigns.unifiedCampaigns":
        return this.unifiedCampaigns.map(({ steps: _s, enrolled_lead_ids: _e, ...rest }) => rest);
      case "Campaigns.saveUnifiedCampaign": {
        const [rawCampaign, rawSteps, confirmRemovePending] = args;
        const c = asObj(rawCampaign);
        const name = normStr(c.name);
        if (name === "") throw new CoreError("invalid_request", "Tên chiến dịch không được để trống");
        const existingId = typeof c.id === "number" && c.id > 0 ? c.id : null;
        const existing = existingId !== null ? this.unifiedCampaigns.find((x) => x.id === existingId) : undefined;
        if (existing && confirmRemovePending !== true) {
          const impact = this.dispatch("Campaigns.unifiedCampaignSaveImpact", [existing.id, rawSteps]) as unknown[];
          if (impact.length > 0) {
            throw new CoreError("invalid_request", "Cần xác nhận xoá bước đang có khách chờ");
          }
        }
        const id = existingId ?? this.nextUnifiedCampaignId++;
        const now = nowIso();
        const steps = Array.isArray(rawSteps)
          ? rawSteps.map((s, idx) => ({ ...asObj(s), id: (asObj(s).id as number | undefined) ?? idx + 1, campaign_id: id, step_order: idx + 1 }))
          : [];
        if (existing) {
          const keptIds = new Set(
            steps.map((s) => s.id).filter((v): v is number => typeof v === "number" && v > 0),
          );
          const removedSteps = existing.steps.filter((s) => typeof s.id === "number" && !keptIds.has(s.id));
          if (removedSteps.length > 0 && existing.enrolled_lead_ids.length > 0) {
            for (const rs of removedSteps) {
              if (!existing.retired_steps.some((x) => x.id === rs.id)) {
                existing.retired_steps.push({ ...rs });
              }
            }
            existing.cancelled_executions += removedSteps.length * existing.enrolled_lead_ids.length;
          }
          existing.name = name;
          existing.description = typeof c.description === "string" ? c.description : null;
          existing.status = typeof c.status === "string" ? c.status : existing.status;
          existing.channel_strategy = typeof c.channel_strategy === "string" ? c.channel_strategy : existing.channel_strategy;
          if ("schedule_config_json" in c) {
            existing.schedule_config_json = typeof c.schedule_config_json === "string" ? c.schedule_config_json : null;
          }
          existing.steps = steps;
          existing.updated_at = now;
        } else {
          this.unifiedCampaigns.push({
            id,
            name,
            description: typeof c.description === "string" ? c.description : null,
            status: typeof c.status === "string" ? c.status : "DRAFT",
            channel_strategy: typeof c.channel_strategy === "string" ? c.channel_strategy : "sequential",
            schedule_config_json: typeof c.schedule_config_json === "string" ? c.schedule_config_json : null,
            created_at: now,
            updated_at: now,
            steps,
            retired_steps: [],
            enrolled_lead_ids: [],
            cancelled_executions: 0,
          });
        }
        return id;
      }
      case "Campaigns.unifiedCampaignSteps": {
        const id = Number(args[0]);
        const c = this.unifiedCampaigns.find((x) => x.id === id);
        if (!c) throw new CoreError("not_found", `Unified campaign ${id} not found`);
        return [...c.steps];
      }
      case "Campaigns.unifiedCampaignSaveImpact": {
        const [rawId, rawNextSteps] = args;
        const c = this.unifiedCampaigns.find((x) => x.id === Number(rawId));
        if (!c || c.enrolled_lead_ids.length === 0) return [];
        const keptIds = new Set(
          (Array.isArray(rawNextSteps) ? rawNextSteps : [])
            .map((s) => asObj(s).id)
            .filter((v): v is number => typeof v === "number" && v > 0),
        );
        return c.steps
          .filter((s) => typeof s.id === "number" && !keptIds.has(s.id))
          .map((s) => ({
            step_id: Number(s.id),
            step_order: Number(s.step_order ?? 1),
            channel: String(s.channel ?? "zalo"),
            pending_leads: c.enrolled_lead_ids.length,
          }));
      }
      case "Campaigns.unifiedCampaignAnalytics": {
        const id = Number(args[0]);
        const c = this.unifiedCampaigns.find((x) => x.id === id);
        if (!c) throw new CoreError("not_found", `Unified campaign ${id} not found`);
        const enrolled = c.enrolled_lead_ids.length;
        const stepCount = c.steps.length;
        const hasRetired = c.retired_steps.length > 0;
        const pending = hasRetired ? 0 : enrolled * stepCount;
        const totalExec = hasRetired ? c.cancelled_executions : pending;
        const retiredRows = c.retired_steps.map((s) => ({
          step_id: Number(s.id ?? 0),
          step_order: Number(s.step_order ?? 1),
          channel: String(s.channel ?? "zalo"),
          retired: true,
          pending: 0,
          sent: 0,
          delivered: 0,
          replied: 0,
          failed: 0,
          skipped: enrolled,
        }));
        const liveRows = c.steps.map((s) => ({
          step_id: Number(s.id ?? 0),
          step_order: Number(s.step_order ?? 1),
          channel: String(s.channel ?? "zalo"),
          retired: false,
          pending,
          sent: 0,
          delivered: 0,
          replied: 0,
          failed: 0,
          skipped: 0,
        }));
        return {
          campaign_id: c.id,
          campaign_name: c.name,
          campaign_status: c.status,
          total_enrolled: enrolled,
          total_steps: stepCount,
          total_executions: totalExec,
          pending_count: pending,
          sent_count: 0,
          delivered_count: 0,
          replied_count: 0,
          failed_count: 0,
          skipped_count: hasRetired ? c.cancelled_executions : 0,
          converted_count: 0,
          response_rate: 0,
          conversion_rate: 0,
          step_breakdown: [...retiredRows, ...liveRows],
        };
      }
      case "Campaigns.enrollLeadsIntoCampaign": {
        const [campaignId, leadIds] = args;
        const c = this.unifiedCampaigns.find((x) => x.id === Number(campaignId));
        if (!c) throw new CoreError("not_found", `Unified campaign ${String(campaignId)} not found`);
        let added = 0;
        for (const raw of Array.isArray(leadIds) ? leadIds : []) {
          const lid = Number(raw);
          if (!c.enrolled_lead_ids.includes(lid)) {
            c.enrolled_lead_ids.push(lid);
            added += 1;
          }
        }
        return added;
      }
      case "Campaigns.startUnifiedCampaign": {
        const c = this.unifiedCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "ACTIVE";
        return null;
      }
      case "Campaigns.pauseUnifiedCampaign": {
        const c = this.unifiedCampaigns.find((x) => x.id === Number(args[0]));
        if (c) c.status = "PAUSED";
        return null;
      }
      case "Campaigns.deleteUnifiedCampaign": {
        const id = Number(args[0]);
        this.unifiedCampaigns = this.unifiedCampaigns.filter((x) => x.id !== id);
        return null;
      }

      // ---- Settings ----
      case "Settings.currency":
        return { ...this.currency };
      case "Settings.updateCurrency": {
        const [base, rate] = args;
        this.currency = {
          base_currency: typeof base === "string" && base !== "" ? base : this.currency.base_currency,
          exchange_rate: typeof rate === "number" && Number.isFinite(rate) ? rate : this.currency.exchange_rate,
        };
        return { ...this.currency };
      }
      case "Settings.language":
        return { ...this.language };
      case "Settings.setLanguage": {
        const lang = typeof args[0] === "string" ? args[0] : "vi";
        this.language = { language: lang };
        return { ...this.language };
      }
      case "Settings.notifications":
        return { ...this.notifications };
      case "Settings.updateNotifications": {
        const next = asObj(args[0]);
        this.notifications = {
          enabled: typeof next.enabled === "boolean" ? next.enabled : this.notifications.enabled,
          sound_enabled: typeof next.sound_enabled === "boolean" ? next.sound_enabled : this.notifications.sound_enabled,
          privacy_mode: typeof next.privacy_mode === "boolean" ? next.privacy_mode : this.notifications.privacy_mode,
          mute_groups: typeof next.mute_groups === "boolean" ? next.mute_groups : this.notifications.mute_groups,
        };
        return { ...this.notifications };
      }
      case "Settings.tray":
        return { ...this.tray };
      case "Settings.setCloseToTray":
        this.tray.close_to_tray = args[0] === true;
        return { ...this.tray };
      case "Settings.setDoNotDisturb":
        this.tray.dnd_enabled = args[0] === true;
        return { ...this.tray };
      case "Settings.autostart":
        return { ...this.autostart };
      case "Settings.setAutostart":
        this.autostart.enabled = args[0] === true;
        return { ...this.autostart };
      case "Settings.storageSummary":
        return cloneStorageSummary(this.storage);
      case "Settings.storageClearCache": {
        try {
          const res = applyStorageClear(this.storage, args[0] as StorageClearCacheArgs | undefined);
          this.storage = cloneStorageSummary(res.summary);
          return res;
        } catch (e) {
          throw mapStorageError(e);
        }
      }
      case "Settings.storageSetLimit": {
        try {
          const raw = args[0];
          const parsed: StorageSetLimitArgs =
            typeof raw === "number" ? { mediaCacheLimitBytes: raw } : (raw as StorageSetLimitArgs);
          const res = applyStorageSetLimit(this.storage, parsed);
          this.storage = cloneStorageSummary(res.summary);
          return res;
        } catch (e) {
          throw mapStorageError(e);
        }
      }

      // ---- Accounts (RS #570 Wave 2) ----
      case "Accounts.list":
      case "Accounts.health": {
        const opts = asObj(args[0]);
        const filterCh = typeof opts.channel === "string" && opts.channel.trim() !== "" ? opts.channel.trim().toLowerCase() : null;
        const filterId = typeof opts.id === "number" && opts.id > 0 ? opts.id : null;
        const items = this.directAccounts
          .map((raw) => {
            const id = Number(raw.id ?? 0);
            const meta = this.accountMeta.get(id) ?? {};
            const pausedAt = meta.pausedAt ?? (typeof raw.pausedAt === "string" ? raw.pausedAt : null);
            const conn = String(raw.connectionStatus ?? "connected");
            const running = pausedAt === null && (conn === "connected" || conn === "synced");
            const status = pausedAt !== null ? "paused" : running ? "running" : "stopped";
            return {
              id,
              channelAccountId: id,
              channel: String(raw.channel ?? "zalo"),
              providerAccountKey: String(raw.providerAccountKey ?? `${String(raw.channel ?? "zalo")}_${id}`),
              displayName: String(raw.displayName ?? `Tài khoản #${id}`),
              label: meta.label !== undefined ? meta.label : (typeof raw.label === "string" ? raw.label : null),
              colorTag: meta.colorTag ?? (typeof raw.colorTag === "string" ? raw.colorTag : "slate"),
              isDefault: meta.isDefault ?? (raw.isDefault === true),
              enabled: true,
              pausedAt,
              proxyUrl: meta.proxyUrl !== undefined ? meta.proxyUrl : (typeof raw.proxyUrl === "string" ? raw.proxyUrl : null),
              ratePolicyJson: meta.ratePolicyJson ?? (typeof raw.ratePolicyJson === "string" ? raw.ratePolicyJson : "{}"),
              healthJson: typeof raw.healthJson === "string" ? raw.healthJson : "{}",
              circuitState: typeof raw.circuitState === "string" ? raw.circuitState : "closed",
              cooldownUntil: typeof raw.cooldownUntil === "string" ? raw.cooldownUntil : null,
              circuitReasonVi: typeof raw.circuitReasonVi === "string" ? raw.circuitReasonVi : null,
              connectionStatus: pausedAt !== null ? "paused" : conn,
              workerRunning: running,
              workerPid: running ? 1000 + id : 0,
              todayOutbound: meta.todayOutbound ?? 0,
              todayColdOutbound: meta.todayColdOutbound ?? 0,
              todayFailed: meta.todayFailed ?? 0,
              status,
              state: status,
              pid: running ? 1000 + id : 0,
              restartCount: 0,
              backoffUntilMs: 0,
              lastSentAt: null,
            };
          })
          .filter((a) => (filterCh === null || a.channel === filterCh) && (filterId === null || a.id === filterId));
        if (key === "Accounts.health") {
          return { poolMax: 32, activeCount: items.filter((i) => i.workerRunning).length, ephemeralCount: 0, accounts: items };
        }
        return items;
      }
      case "Accounts.updateMeta": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? req.accountId ?? 0);
        const cur = this.accountMeta.get(id) ?? {};
        if ("label" in req) cur.label = typeof req.label === "string" && req.label.trim() !== "" ? req.label.trim() : null;
        if (typeof req.colorTag === "string") cur.colorTag = req.colorTag;
        if ("proxyUrl" in req) cur.proxyUrl = typeof req.proxyUrl === "string" && req.proxyUrl.trim() !== "" ? req.proxyUrl.trim() : null;
        if (typeof req.ratePolicyJson === "string") cur.ratePolicyJson = req.ratePolicyJson;
        this.accountMeta.set(id, cur);
        const list = this.dispatch("Accounts.list", [{ id }]) as Array<Record<string, unknown>>;
        return list[0] ?? null;
      }
      case "Accounts.setDefault": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? req.accountId ?? args[0] ?? 0);
        const target = this.directAccounts.find((a) => Number(a.id) === id);
        if (!target) throw new CoreError("not_found", `Account ${id} not found`);
        const ch = String(target.channel ?? "");
        for (const a of this.directAccounts) {
          if (String(a.channel ?? "") === ch) {
            const aid = Number(a.id);
            const cur = this.accountMeta.get(aid) ?? {};
            cur.isDefault = aid === id;
            this.accountMeta.set(aid, cur);
          }
        }
        const list = this.dispatch("Accounts.list", [{ id }]) as Array<Record<string, unknown>>;
        return list[0] ?? null;
      }
      case "Accounts.pause": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? req.accountId ?? args[0] ?? 0);
        const cur = this.accountMeta.get(id) ?? {};
        cur.pausedAt = nowIso();
        this.accountMeta.set(id, cur);
        const list = this.dispatch("Accounts.list", [{ id }]) as Array<Record<string, unknown>>;
        return list[0] ?? null;
      }
      case "Accounts.resume": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? req.accountId ?? args[0] ?? 0);
        const cur = this.accountMeta.get(id) ?? {};
        cur.pausedAt = null;
        this.accountMeta.set(id, cur);
        const list = this.dispatch("Accounts.list", [{ id }]) as Array<Record<string, unknown>>;
        return list[0] ?? null;
      }
      case "Accounts.testProxy": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? 0);
        const rawUrl = normStr(req.proxyUrl) || (id > 0 ? normStr(this.accountMeta.get(id)?.proxyUrl) : "");
        if (rawUrl === "") {
          return {
            ok: false,
            latencyMs: 0,
            scheme: "",
            maskedProxy: null,
            code: "PROXY_MISSING",
            message: "Chưa nhập địa chỉ Proxy để kiểm tra.",
          };
        }
        const masked = rawUrl.replace(/\b((?:https?|socks5h?):\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1***@");
        const scheme = rawUrl.split("://")[0]?.toLowerCase() ?? "http";
        const fail = rawUrl.includes("fail") || rawUrl.includes("dead");
        return {
          ok: !fail,
          latencyMs: fail ? 0 : 42,
          scheme,
          maskedProxy: masked,
          ...(fail ? { code: "PROXY_CONNECT_FAILED" } : {}),
          message: fail ? `Không kết nối được proxy ${masked}.` : `Kết nối proxy ${masked} thành công (42 ms).`,
        };
      }

      // ---- Email (RS #571 Wave 3) ----
      case "Email.list": {
        const opts = asObj(args[0]);
        const includeDisabled = opts.includeDisabled === true;
        return this.emailAccounts
          .filter((a) => includeDisabled || a.enabled)
          .map((a) => {
            const meta = this.accountMeta.get(a.channelAccountId);
            return {
              ...a,
              label: meta?.label !== undefined ? meta.label : a.label,
              colorTag: meta?.colorTag ?? a.colorTag,
              isDefault: meta?.isDefault ?? a.isDefault,
              pausedAt: meta?.pausedAt !== undefined ? meta.pausedAt : a.pausedAt,
            };
          });
      }
      case "Email.save": {
        const req = asObj(args[0]);
        const reqId = typeof req.id === "number" && req.id > 0 ? req.id : null;
        const existing = reqId !== null ? this.emailAccounts.find((e) => e.id === reqId || e.channelAccountId === reqId) : undefined;
        const id = existing ? existing.id : this.nextEmailAccountId++;
        const legacyId = existing?.legacySmtpServerId ?? this.nextSmtpId++;
        const fromEmail = normStr(req.fromEmail ?? req.from_email);
        if (fromEmail === "") throw new CoreError("invalid_request", "Thiếu email người gửi");
        const smtpHost = normStr(req.smtpHost ?? req.smtp_host);
        if (smtpHost === "") throw new CoreError("invalid_request", "Thiếu SMTP host");
        const name = normStr(req.name) || existing?.name || fromEmail;
        const smtpPort = typeof req.smtpPort === "number" && req.smtpPort > 0 ? req.smtpPort : (existing?.smtpPort ?? 587);
        const smtpSecurity = normStr(req.smtpSecurity) || existing?.smtpSecurity || "STARTTLS";
        const smtpUsername = typeof req.smtpUsername === "string" ? req.smtpUsername.trim() : (existing?.smtpUsername ?? fromEmail);
        const imapEnabled = typeof req.imapEnabled === "boolean" ? req.imapEnabled : (existing?.imapEnabled ?? false);
        const imapHost = typeof req.imapHost === "string" ? req.imapHost.trim() : (existing?.imapHost ?? "");
        const imapPort = typeof req.imapPort === "number" && req.imapPort > 0 ? req.imapPort : (existing?.imapPort ?? 993);
        const imapSecurity = normStr(req.imapSecurity) || existing?.imapSecurity || "TLS";
        const imapUsername = typeof req.imapUsername === "string" ? req.imapUsername.trim() : (existing?.imapUsername ?? (smtpUsername || fromEmail));
        const syncFolders = Array.isArray(req.syncFolders)
          ? (req.syncFolders as unknown[]).filter((x): x is string => typeof x === "string" && x.trim() !== "")
          : (existing?.syncFolders ?? ["INBOX"]);
        const row: EmailAccountRow = {
          id,
          channelAccountId: id,
          legacySmtpServerId: legacyId,
          name,
          label: typeof req.label === "string" && req.label.trim() !== "" ? req.label.trim() : (existing?.label ?? null),
          colorTag: typeof req.colorTag === "string" && req.colorTag.trim() !== "" ? req.colorTag.trim() : (existing?.colorTag ?? "slate"),
          isDefault: existing?.isDefault ?? this.emailAccounts.length === 0,
          enabled: true,
          pausedAt: existing?.pausedAt ?? null,
          authType: normStr(req.authType) || existing?.authType || "app_password",
          fromEmail,
          fromName: typeof req.fromName === "string" ? req.fromName.trim() : (existing?.fromName ?? ""),
          smtpHost,
          smtpPort,
          smtpSecurity,
          smtpUsername,
          imapEnabled,
          imapHost,
          imapPort,
          imapSecurity,
          imapUsername,
          syncFolders: syncFolders.length > 0 ? syncFolders : ["INBOX"],
          signatureText: typeof req.signatureText === "string" ? req.signatureText : (existing?.signatureText ?? ""),
          hasPassword: existing?.hasPassword === true || (typeof req.password === "string" && req.password !== ""),
          connectionStatus: "connected",
          lastError: null,
          lastUidValidity: existing?.lastUidValidity ?? null,
          lastUid: existing?.lastUid ?? 0,
        };
        const idx = this.emailAccounts.findIndex((e) => e.id === id);
        if (idx >= 0) this.emailAccounts[idx] = row;
        else this.emailAccounts.push(row);
        // Keep legacy `smtpServers` in sync so EmailOutreachScreen and legacy tests stay 100% compatible.
        const smtpRow: SmtpServerRow = {
          id: legacyId,
          name: row.name,
          host: row.smtpHost,
          port: row.smtpPort,
          username: row.smtpUsername,
          from_email: row.fromEmail,
          from_name: row.fromName || null,
          security: row.smtpSecurity,
          created_at: nowIso(),
        };
        const sIdx = this.smtpServers.findIndex((s) => s.id === legacyId);
        if (sIdx >= 0) this.smtpServers[sIdx] = smtpRow;
        else this.smtpServers.push(smtpRow);
        // Also mirror in `directAccounts` so `Accounts.*` and `NewChatDialog` see it seamlessly.
        const dIdx = this.directAccounts.findIndex((a) => Number(a.id) === id);
        const directRow = {
          id,
          channel: "email",
          providerAccountKey: `email:${row.fromEmail.toLowerCase()}`,
          displayName: row.name,
          label: row.label,
          colorTag: row.colorTag,
          isDefault: row.isDefault,
          connectionStatus: "connected",
        };
        if (dIdx >= 0) this.directAccounts[dIdx] = directRow;
        else this.directAccounts.push(directRow);
        return row;
      }
      case "Email.delete": {
        const req = asObj(args[0]);
        const id = Number(req.id ?? args[0] ?? 0);
        const found = this.emailAccounts.find((e) => e.id === id || e.channelAccountId === id || e.legacySmtpServerId === id);
        if (found) {
          this.emailAccounts = this.emailAccounts.filter((e) => e.id !== found.id);
          if (found.legacySmtpServerId !== null) {
            this.smtpServers = this.smtpServers.filter((s) => s.id !== found.legacySmtpServerId);
          }
          this.directAccounts = this.directAccounts.filter((a) => Number(a.id) !== found.channelAccountId);
        } else {
          this.smtpServers = this.smtpServers.filter((s) => s.id !== id);
        }
        return { ok: true, id, historyPreserved: true };
      }
      case "Email.testConnection": {
        const req = asObj(args[0]);
        const smtpHost = normStr(req.smtpHost);
        const imapEnabled = req.imapEnabled === true;
        const imapHost = normStr(req.imapHost);
        const smtpOk = smtpHost !== "" && !smtpHost.includes("fail");
        const imapOk = !imapEnabled || (imapHost !== "" && !imapHost.includes("fail"));
        return {
          ok: smtpOk && imapOk,
          smtp: {
            ok: smtpOk,
            replyCode: smtpOk ? 250 : 535,
            message: smtpOk ? `SMTP OK (${smtpHost}:${Number(req.smtpPort ?? 587)})` : "SMTP xác thực thất bại",
          },
          imap: imapEnabled
            ? {
                ok: imapOk,
                skipped: false,
                mailboxCount: imapOk ? 42 : 0,
                message: imapOk ? `IMAP OK (${imapHost}:${Number(req.imapPort ?? 993)}, 42 thư)` : "IMAP kết nối thất bại",
              }
            : { ok: true, skipped: true, message: "Chưa bật IMAP" },
          message: smtpOk && imapOk ? "Kết nối SMTP & IMAP thành công." : "Kiểm tra kết nối thất bại.",
        };
      }
      case "Email.syncNow": {
        const active = this.emailAccounts.filter((e) => e.enabled && e.imapEnabled && !e.pausedAt);
        return { ok: true, syncedAccounts: active.length, fetchedMessages: 0 };
      }
      case "Email.startOAuth": {
        const req = asObj(args[0]);
        const provider = normStr(req.provider).toLowerCase() === "microsoft" ? "microsoft" : "google";
        return {
          attemptId: `oauth-test-${Date.now().toString(36)}`,
          provider: provider === "microsoft" ? "oauth2_microsoft" : "oauth2_google",
          authUrl: `http://127.0.0.1:43111/oauth2/mock-authorize?provider=${provider}`,
          redirectUri: "http://127.0.0.1:43111/oauth2/callback",
          expiresInSecs: 180,
        };
      }
      case "Email.cancelOAuth": {
        return { cancelled: true };
      }

      // ---- Zalo ----
      case "Zalo.accounts":
        return [...this.zaloAccounts];
      case "Zalo.reconnect": {
        const key = normStr(args[0]);
        const found = this.zaloAccounts.find((a) => a.account_key === key || a.imei === key || a.zalo_uid === key);
        if (!found) throw new CoreError("not_found", `Zalo account ${key} not found`);
        return { status: "ok" };
      }
      case "Zalo.deleteSession": {
        const imei = normStr(args[0]);
        this.zaloAccounts = this.zaloAccounts.filter((a) => a.imei !== imei);
        return null;
      }
      case "Zalo.startQrLogin":
      case "Zalo.verifySession":
        return { status: "ok" };

      // ---- AI ----
      case "Ai.proposals":
        return [...this.aiProposals];
      case "Ai.editProposal":
      case "Ai.reviewProposal":
        return null;
      case "Ai.leadEvidenceContext":
        return { lead: null, recent_messages: [], activities: [] };

      // ---- Facebook ----
      case "Facebook.accounts":
        return [...this.fbAccounts];
      case "Facebook.deleteAccount": {
        const id = Number(args[0]);
        this.fbAccounts = this.fbAccounts.filter((a) => a.id !== id);
        return null;
      }
      case "Facebook.scheduledPosts":
        return [...this.fbPosts];
      case "Facebook.schedulePost": {
        const req = asObj(args[0]);
        const id = this.nextFbPostId++;
        const post = { id, status: "scheduled", ...req, created_at: nowIso() };
        this.fbPosts.push(post);
        return post;
      }
      case "Facebook.publishPostNow":
      case "Facebook.cancelScheduledPost":
        return null;
      case "Facebook.commentAutomations":
        return [...this.fbAutomations];
      case "Facebook.createCommentAutomation": {
        const req = asObj(args[0]);
        const id = this.nextFbAutoId++;
        const row = { id, is_active: true, ...req, created_at: nowIso() };
        this.fbAutomations.push(row);
        return row;
      }
      case "Facebook.updateCommentAutomation":
      case "Facebook.deleteCommentAutomation":
        return null;
      case "Facebook.commentLogs":
        return [...this.fbLogs];
      case "Facebook.pageHealth":
        return { status: "healthy", missing_scopes: [] };

      // ---- GoogleMaps / GoogleMapsMore ----
      case "GoogleMaps.listJobs":
        return this.scraperJobs.map(({ units: _u, places: _p, ...rest }) => rest);
      case "GoogleMaps.getJob": {
        const id = normStr(args[0]);
        const found = this.scraperJobs.find((j) => j.id === id);
        if (!found) throw new CoreError("not_found", `Job ${id} not found`);
        return {
          ...found,
          job: {
            id: found.id,
            keyword: found.keyword,
            location: found.location,
            status: found.status,
            stage: found.stage,
            mode: found.mode,
            headless: found.headless,
            total_discovered: found.total_discovered,
            total_qualified: found.total_qualified,
            total_units: found.total_units,
            processed_units: found.processed_units,
            failed_units: found.failed_units,
            started_at: found.started_at,
            created_at: found.created_at,
          },
        };
      }
      case "GoogleMaps.createJob": {
        const req = asObj(args[0]);
        const id = `job-${this.nextJobSeq++}`;
        const now = nowIso();
        const job: ScraperJobRow = {
          id,
          version: 1,
          keyword: normStr(req.keyword),
          location: normStr(req.location),
          status: "running",
          stage: "scraping",
          mode: normStr(req.mode) || "keyword",
          bbox: Array.isArray(req.bbox) ? req.bbox.map(Number) : undefined,
          step_km: typeof req.step_km === "number" ? req.step_km : undefined,
          headless: req.headless !== false,
          businesses_discovered: 0,
          total_discovered: 0,
          total_qualified: 0,
          discovered_count: 0,
          qualified_count: 0,
          total_units: 1,
          processed_units: 0,
          failed_units: 0,
          started_at: now,
          created_at: now,
          units: [],
          places: [],
        };
        this.scraperJobs.unshift(job);
        return { id };
      }
      case "GoogleMaps.pauseJob": {
        const j = this.scraperJobs.find((x) => x.id === normStr(args[0]));
        if (j) {
          j.status = "paused";
          j.version += 1;
        }
        return j ? { id: j.id, status: j.status } : null;
      }
      case "GoogleMaps.resumeJob": {
        const j = this.scraperJobs.find((x) => x.id === normStr(args[0]));
        if (j) {
          j.status = "running";
          j.version += 1;
        }
        return j ? { id: j.id, status: j.status } : null;
      }
      case "GoogleMaps.cancelJob": {
        const j = this.scraperJobs.find((x) => x.id === normStr(args[0]));
        if (j) {
          j.status = "cancelled";
          j.version += 1;
        }
        return j ? { id: j.id, status: j.status } : null;
      }
      case "GoogleMaps.deleteJob": {
        const id = normStr(args[0]);
        this.scraperJobs = this.scraperJobs.filter((x) => x.id !== id);
        return null;
      }
      case "GoogleMaps.resultsPage": {
        const [jobId, query, cursor, limit] = args;
        const j = this.scraperJobs.find((x) => x.id === normStr(jobId));
        const all = j ? j.places : [];
        const q = lower(asObj(query).search ?? "").trim();
        const filtered = q === "" ? all : all.filter((p) => `${String(p.name ?? "")} ${String(p.address ?? "")}`.toLowerCase().includes(q));
        return this.paginate(filtered, cursor, limit);
      }
      case "GoogleMaps.runtimeStatus":
        throw new CoreError("unavailable", "browser sidecar is not installed");
      case "GoogleMapsMore.prepareRuntime":
        return { installed: true, version: "test" };
      case "GoogleMapsMore.presetProvinces":
        return {
          "Thành phố Hồ Chí Minh": { minLat: 10.37, maxLat: 11.16, minLng: 106.36, maxLng: 107.03 },
          "Thành phố Hà Nội": { minLat: 20.56, maxLat: 21.38, minLng: 105.28, maxLng: 106.02 },
        };
      case "GoogleMapsMore.countries":
        return [
          { code: "VN", name: "Vietnam" },
          { code: "TH", name: "Thailand" },
        ];
      case "GoogleMapsMore.countryStatus": {
        const cc = normStr(args[0]) || "VN";
        return { country_code: cc, state: "ready", record_count: 3, last_error: null };
      }
      case "GoogleMapsMore.areas":
        return [];
      case "GoogleMapsMore.searchAreas":
        return [];
      case "GoogleMapsMore.planGrid": {
        const [bbox, stepKm] = args;
        const arr = Array.isArray(bbox) ? bbox.map(Number) : [0, 0, 0, 0];
        const step = typeof stepKm === "number" && stepKm > 0 ? stepKm : 2;
        // Bbox order is [latMin, latMax, lngMin, lngMax] (`stores/scraperGrid.ts`).
        const heightKm = Math.max(1, Math.abs((arr[1] ?? 0) - (arr[0] ?? 0)) * 111);
        const widthKm = Math.max(1, Math.abs((arr[3] ?? 0) - (arr[2] ?? 0)) * 111);
        const areaKm2 = Math.round(heightKm * widthKm);
        const cells = Math.max(1, Math.ceil(heightKm / step) * Math.ceil(widthKm / step));
        const exceeds = cells > 2500;
        const recommended = exceeds ? Math.min(50, Math.ceil(Math.sqrt((heightKm * widthKm) / 2000) * 10) / 10) : null;
        return {
          area_km2: areaKm2,
          width_km: Math.round(widthKm),
          height_km: Math.round(heightKm),
          requested_step_km: step,
          effective_step_km: step,
          estimated_cells: cells,
          recommended_step_km: recommended,
          exceeds_limit: exceeds,
          estimated_chunks: Math.max(1, Math.ceil(cells / 50)),
        };
      }
      case "GoogleMapsMore.resolveBounds":
      case "GoogleMapsMore.geocodeBbox":
        return { bbox: [10.7, 10.85, 106.6, 106.75], display_name: "Hồ Chí Minh" };
      case "GoogleMapsMore.retryFailedUnits": {
        const j = this.scraperJobs.find((x) => x.id === normStr(args[0]));
        if (j) {
          j.status = "running";
          j.stage = "scraping";
          j.failed_units = 0;
          j.version += 1;
        }
        return { retried: 1 };
      }
      case "GoogleMapsMore.retryEmailEnrichment": {
        const j = this.scraperJobs.find((x) => x.id === normStr(args[0]));
        if (j) {
          j.status = "running";
          j.stage = "email_enrichment";
          j.version += 1;
        }
        return { retried: 1 };
      }

      default:
        throw new CoreError("unavailable", `TestCore has no handler for ${key}`);
    }
  }
}

const coresByDir = new Map<string, TestCoreState>();
let activeCore: TestCoreState | null = null;
const sandboxFs = memoryFs();

function ensureActiveCore(dir?: string): TestCoreState {
  const key = dir && dir.trim() !== "" ? dir.trim() : activeCore?.dir ?? "/tmp/rustsale-v4-test-default";
  let state = coresByDir.get(key);
  if (!state) {
    state = new TestCoreState(key);
    coresByDir.set(key, state);
  }
  activeCore = state;
  return state;
}

// Configure default in-memory Demo harness immediately so `Demo.prepare(dir)` before `startTestCore(dir)` works.
configureDemoHarness({
  fs: sandboxFs,
  tempBase: "/tmp",
  driver: {
    seed: (dir) => ensureActiveCore(dir).demoDriver().seed(dir),
    seedZaloAccount: (dir) => ensureActiveCore(dir).demoDriver().seedZaloAccount(dir),
  },
});

/**
 * Drop-in pure-TSX replacement for `Host.start(dir)` in headless UI tests.
 * Reuses the in-memory DB for the same `dir` (matching v3 `Host.start`), and wires `coreBridge`, `core.ts`,
 * `engineOps.ts`, and `Demo` in the test VM to that DB.
 */
export async function startTestCore(dir: string): Promise<{ dataDir: string }> {
  const state = ensureActiveCore(dir);
  configureCoreRuntime({
    readProcessDataDir: () => state.dir,
    connectWorker: async () => undefined,
    disconnectWorker: async () => undefined,
    startEngine: () => undefined,
    stopEngine: async () => undefined,
    isWorkerEnabled: () => false,
  });
  registerRulPort({
    call: async (module, command, args) => state.dispatch(`${module}.${command}`, args),
  });
  setRouteAllForTests(true);
  useEngineCaller(async (op, args) => state.dispatch(`Engine.${op}`, args === undefined ? [] : [args]));
  return { dataDir: state.dir };
}

function errorCodeOf(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === "string" && c !== "" ? c : "internal";
}

function resolveOverride(overrides: TestOverrides, key: string, args: unknown[]): { hit: boolean; args: unknown[]; fn?: TestOverrideFn } {
  if (key in overrides) return { hit: true, args, fn: overrides[key] };
  // Map engineBridge/EngineImportLeads engine ops back to their legacy override keys used by tests.
  if (key === "Engine.importLeads.inspectFile" && "ImportLeads.inspectFile" in overrides) {
    const a = asObj(args[0]);
    return { hit: true, args: [a.file_path, a.sheet_name], fn: overrides["ImportLeads.inspectFile"] };
  }
  if (key === "Engine.importLeads.execute" && "ImportLeads.execute" in overrides) {
    const a = asObj(args[0]);
    return { hit: true, args: [a.options], fn: overrides["ImportLeads.execute"] };
  }
  if (key === "Engine.importLeads.discardFile" && "ImportLeads.discardFile" in overrides) {
    const a = asObj(args[0]);
    return { hit: true, args: [a.file_path], fn: overrides["ImportLeads.discardFile"] };
  }
  return { hit: false, args };
}

/**
 * Opens the app inside headless `nsh test` wired to the active `TestCoreState` plus optional per-command `overrides`.
 * Replaces `open("./App.tsx", { modules: { ... } })` with a hand-made native module with zero native-module dependency.
 */
export async function openTestApp(options: OpenTestAppOptions = {}): Promise<Awaited<ReturnType<typeof open>>> {
  const state = ensureActiveCore();
  const { entry: rawEntry, overrides = {}, sys, modules: extraModules, ...rest } = options;
  const entry = rawEntry === undefined || rawEntry === "./App.tsx" ? "./harness/TestApp.tsx" : rawEntry;

  const baseModules: Record<string, Record<string, unknown>> = {};
  if (sys !== undefined) {
    for (const [mod, members] of Object.entries(gapModules(sys))) {
      baseModules[mod] = { ...(members as Record<string, unknown>) };
    }
  }
  if (extraModules !== undefined && extraModules !== null) {
    for (const [mod, members] of Object.entries(extraModules)) {
      baseModules[mod] = { ...(baseModules[mod] ?? {}), ...(members as Record<string, unknown>) };
    }
  }

  const prevProcess = (baseModules.process ?? {}) as Record<string, unknown>;
  const prevRun = typeof prevProcess["default.run"] === "function"
    ? (prevProcess["default.run"] as (program: string, args: string[], options?: unknown) => Promise<unknown>)
    : null;

  baseModules.process = {
    ...prevProcess,
    "default.dataDir": prevProcess["default.dataDir"] ?? state.dir,
    "default.platform": prevProcess["default.platform"] ?? sys?.deps.platform ?? "linux",
    "default.run": async (program: string, args: string[], runOpts?: unknown) => {
      if (program === TEST_RPC_PROGRAM) {
        const { key, args: callArgs } = JSON.parse(args[0] ?? "{}") as { key: string; args: unknown[] };
        try {
          const matched = resolveOverride(overrides, key, callArgs ?? []);
          const value = matched.hit
            ? await matched.fn!(...matched.args)
            : await state.dispatch(key, callArgs ?? []);
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }),
            stderr: "",
          };
        } catch (e) {
          return {
            code: 0,
            signal: null,
            stdout: JSON.stringify({
              ok: false,
              code: errorCodeOf(e),
              message: e instanceof Error ? e.message : String(e),
            }),
            stderr: "",
          };
        }
      }
      if (prevRun !== null) return prevRun(program, args, runOpts);
      return { code: 0, signal: null, stdout: "", stderr: "" };
    },
  };

  return open(entry, {
    ...rest,
    modules: baseModules as OpenOptions["modules"],
  });
}
