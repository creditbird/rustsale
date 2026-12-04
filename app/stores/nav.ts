import { signal } from "nsh";
import type { IconName } from "../ui/Icon";

export type RouteId =
  | "dashboard" | "scraper" | "leads" | "categories" | "conversation"
  | "campaign_center" | "template_center" | "ai_approval" | "facebook_hub"
  | "outreach" | "whatsapp_outreach" | "email_outreach" | "pipeline"
  | "contacts" | "settings";

/** The sidebar's items, in v2's order. */
export const NAV: { id: RouteId; label: string; icon: IconName }[] = [
  { id: "dashboard", label: "Tổng quan", icon: "layout-dashboard" },
  { id: "scraper", label: "Thu thập Maps", icon: "map-pin" },
  { id: "leads", label: "Khách hàng", icon: "users" },
  { id: "categories", label: "Danh mục", icon: "tag" },
  { id: "conversation", label: "Hội thoại", icon: "message-square" },
  { id: "campaign_center", label: "Chiến dịch", icon: "megaphone" },
  { id: "template_center", label: "Thư viện Mẫu", icon: "file-text" },
  { id: "ai_approval", label: "Duyệt AI", icon: "sparkles" },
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
