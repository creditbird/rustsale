/**
 * RS-V4 (#135, #190b): the one place the UI reaches the core for Hội thoại (Conversation), Danh bạ (Contacts) and
 * Rule AI (AI approval). Screens import these modules from here; each command is answered by the registered port
 * (the Rul worker or the engine sidecar, see `coreRoute.ts`). There is no native fallback: when nothing is wired
 * the command fails closed with `CoreError("unavailable", ...)` (`coreTypes.ts`).
 * Method names, arguments and answers are exactly the legacy ones, so no screen changes behaviour.
 */
import { routed } from "./coreRoute";
import { type CoreNamespace, unavailableCore } from "./coreTypes";

export const Conversations: CoreNamespace = routed("Conversations", () => unavailableCore("Conversations"));
export const ConversationActions: CoreNamespace = routed("ConversationActions", () => unavailableCore("ConversationActions"));
export const ConversationNetwork: CoreNamespace = routed("ConversationNetwork", () => unavailableCore("ConversationNetwork"));
export const Leads: CoreNamespace = routed("Leads", () => unavailableCore("Leads"));
export const LeadsMore: CoreNamespace = routed("LeadsMore", () => unavailableCore("LeadsMore"));
export const Deals: CoreNamespace = routed("Deals", () => unavailableCore("Deals"));
export const Facebook: CoreNamespace = routed("Facebook", () => unavailableCore("Facebook"));
export const Zalo: CoreNamespace = routed("Zalo", () => unavailableCore("Zalo"));
export const Ai: CoreNamespace = routed("Ai", () => unavailableCore("Ai"));
export const Settings: CoreNamespace = routed("Settings", () => unavailableCore("Settings"));
export const Templates: CoreNamespace = routed("Templates", () => unavailableCore("Templates"));
export const Campaigns: CoreNamespace = routed("Campaigns", () => unavailableCore("Campaigns"));
export const Categories: CoreNamespace = routed("Categories", () => unavailableCore("Categories"));
export const GoogleMaps: CoreNamespace = routed("GoogleMaps", () => unavailableCore("GoogleMaps"));
export const GoogleMapsMore: CoreNamespace = routed("GoogleMapsMore", () => unavailableCore("GoogleMapsMore"));
export const ImportLeads: CoreNamespace = routed("ImportLeads", () => unavailableCore("ImportLeads"));
/** RS #570 (Wave 2): unified multi-account management RPCs on `rsale-daemon` (`accounts.*`). */
export const Accounts: CoreNamespace = routed("Accounts", () => unavailableCore("Accounts"));
/** RS #571 (Wave 3): 2-way multi-account Email (SMTP + IMAP) RPCs on `rsale-daemon` (`email.*`). */
export const Email: CoreNamespace = routed("Email", () => unavailableCore("Email"));
/** Facade alias for `Email` (`Email.list`, `Email.save`, `Email.delete`, `Email.testConnection`, `Email.syncNow`). */
export const EmailAccounts: CoreNamespace = Email;

export { registerRulPort, setMode, type Backend, type Mode, type RulPort } from "./coreRoute";
export type {
  EnrichZaloMemberRequest,
  EnrichZaloMemberResult,
  SendZaloFriendRequest,
  SendZaloFriendRequestResult,
  BackupChannelCount,
  BackupChannelsSummary,
  BackupCreateResult,
  BackupDataSummary,
  BackupInspectResult,
  BackupRestoreResult,
  BackupStageBeginResult,
  BackupStageChunkResult,
  BackupStageDiscardResult,
  BackupStageFinishResult,
  ZaloGroupHistorySyncResult,
} from "./engineBridge";
export type {
  AccountCircuitBreakerStatus,
  RotationStrategy,
  TestProxyArgs,
  TestProxyResult,
} from "./accounts";
export type {
  EmailAccountItem,
  EmailAuthType,
  EmailCancelOAuthResult,
  EmailDeleteResult,
  EmailMessageMeta,
  EmailOAuthNotConfiguredInfo,
  EmailOAuthProvider,
  EmailOAuthStatusEvent,
  EmailProviderPreset,
  EmailProviderPresetId,
  EmailSaveArgs,
  EmailSecurity,
  EmailStartOAuthArgs,
  EmailStartOAuthResult,
  EmailSyncNowResult,
  EmailTestConnectionArgs,
  EmailTestConnectionResult,
  EmailTestSubResult,
} from "./emailAccounts";
export type {
  StorageCategoryKey,
  StorageCategoryStats,
  StorageClearCacheArgs,
  StorageClearCacheResult,
  StorageClearScope,
  StorageLimitPreset,
  StorageMediaStats,
  StorageSetLimitArgs,
  StorageSetLimitResult,
  StorageSummary,
} from "./storageOps";
