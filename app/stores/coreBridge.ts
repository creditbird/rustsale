/**
 * RS-V4 (#135): the one place the UI reaches the core for Hội thoại (Conversation), Danh bạ (Contacts) and
 * Rule AI (AI approval). Screens import these modules from here instead of `rustsale/native`; each command is
 * answered by the legacy `rustsale-core` unless it is in `RUL_PARITY` and the Rul core is loaded (see `coreRoute.ts`).
 * Method names, arguments and answers are exactly the legacy ones, so no screen changes behaviour.
 */
import {
  Ai as NativeAi,
  Campaigns as NativeCampaigns,
  Categories as NativeCategories,
  ConversationActions as NativeConversationActions,
  ConversationNetwork as NativeConversationNetwork,
  Conversations as NativeConversations,
  Deals as NativeDeals,
  Facebook as NativeFacebook,
  GoogleMaps as NativeGoogleMaps,
  GoogleMapsMore as NativeGoogleMapsMore,
  Leads as NativeLeads,
  LeadsMore as NativeLeadsMore,
  Settings as NativeSettings,
  Templates as NativeTemplates,
  Zalo as NativeZalo,
} from "rustsale/native";
import { routed } from "./coreRoute";

export const Conversations: typeof NativeConversations = routed("Conversations", () => NativeConversations);
export const ConversationActions: typeof NativeConversationActions = routed("ConversationActions", () => NativeConversationActions);
export const ConversationNetwork: typeof NativeConversationNetwork = routed("ConversationNetwork", () => NativeConversationNetwork);
export const Leads: typeof NativeLeads = routed("Leads", () => NativeLeads);
export const LeadsMore: typeof NativeLeadsMore = routed("LeadsMore", () => NativeLeadsMore);
export const Deals: typeof NativeDeals = routed("Deals", () => NativeDeals);
export const Facebook: typeof NativeFacebook = routed("Facebook", () => NativeFacebook);
export const Zalo: typeof NativeZalo = routed("Zalo", () => NativeZalo);
export const Ai: typeof NativeAi = routed("Ai", () => NativeAi);
export const Settings: typeof NativeSettings = routed("Settings", () => NativeSettings);
export const Templates: typeof NativeTemplates = routed("Templates", () => NativeTemplates);
export const Campaigns: typeof NativeCampaigns = routed("Campaigns", () => NativeCampaigns);
export const Categories: typeof NativeCategories = routed("Categories", () => NativeCategories);
export const GoogleMaps: typeof NativeGoogleMaps = routed("GoogleMaps", () => NativeGoogleMaps);
export const GoogleMapsMore: typeof NativeGoogleMapsMore = routed("GoogleMapsMore", () => NativeGoogleMapsMore);

export { registerRulPort, setMode, type Backend, type Mode, type RulPort } from "./coreRoute";
