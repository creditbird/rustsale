import { signal } from "nsh";
import type { IconName } from "../ui/Icon";

export type RouteId =
  | "dashboard" | "scraper" | "leads" | "categories" | "conversation"
  | "campaign_center" | "template_center" | "facebook_hub"
  | "outreach" | "whatsapp_outreach" | "email_outreach" | "pipeline"
  | "contacts" | "settings";

/** The sidebar's items, in v2's order (RS #360: `ai_approval` removed). */
export const NAV: { id: RouteId; label: string; icon: IconName }[] = [
  { id: "dashboard", label: "Tổng quan", icon: "layout-dashboard" },
  { id: "scraper", label: "Thu thập Maps", icon: "map-pin" },
  { id: "leads", label: "Khách hàng", icon: "users" },
  { id: "categories", label: "Danh mục", icon: "tag" },
  { id: "conversation", label: "Hội thoại", icon: "message-square" },
  { id: "campaign_center", label: "Chiến dịch", icon: "megaphone" },
  { id: "template_center", label: "Thư viện Mẫu", icon: "file-text" },
  { id: "facebook_hub", label: "Facebook", icon: "globe" },
  { id: "outreach", label: "Zalo Outreach", icon: "message-circle" },
  { id: "whatsapp_outreach", label: "WhatsApp", icon: "phone" },
  { id: "email_outreach", label: "Email", icon: "mail" },
  { id: "pipeline", label: "Pipeline", icon: "kanban" },
  { id: "contacts", label: "Danh bạ", icon: "contact" },
  { id: "settings", label: "Cài đặt", icon: "settings" },
];

/** The screen on show. */
export const route = signal<RouteId>("leads");

/** RS #494: the sidebar's groups, in order. `settings` is not in a group: it sits alone at the bottom. */
export interface NavGroup {
  id: "sales" | "channels" | "tools";
  heading: string;
  items: { id: RouteId; /** Shorter text than the route's full label (the channel entries). */ label?: string }[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    id: "sales",
    heading: "Bán hàng",
    items: [{ id: "dashboard" }, { id: "leads" }, { id: "pipeline" }, { id: "contacts" }],
  },
  {
    id: "channels",
    heading: "Hội thoại & kênh",
    items: [
      { id: "conversation" },
      { id: "outreach", label: "Zalo" },
      { id: "whatsapp_outreach" },
      { id: "facebook_hub", label: "Messenger" },
      { id: "email_outreach" },
    ],
  },
  {
    id: "tools",
    heading: "Công cụ",
    items: [{ id: "scraper" }, { id: "campaign_center" }, { id: "template_center" }, { id: "categories" }],
  },
];
