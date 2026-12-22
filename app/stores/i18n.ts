/**
 * RS-V4 #360 (1C): reactive UI language state (`vi` | `en`) hydrated from `Settings.language()` on boot
 * and updated immediately when `Settings.setLanguage` succeeds, so switching Vietnamese <-> English
 * repaints the sidebar and screens without a restart.
 *
 * Vietnamese strings match the original UI verbatim so existing assertions stay green.
 */
import { signal } from "nsh";
import type { RouteId } from "./nav";

export type AppLanguage = "vi" | "en";

export const DEFAULT_LANGUAGE: AppLanguage = "vi";

export const appLanguage = signal<AppLanguage>(DEFAULT_LANGUAGE);

/** Extracts `"vi"` or `"en"` from a bare string or `{ language }` record; defaults to `"vi"`. */
export function normalizeLanguage(v: unknown): AppLanguage {
  if (v === "en" || v === "vi") return v;
  if (typeof v === "object" && v !== null) {
    const raw = (v as Record<string, unknown>).language;
    if (raw === "en" || raw === "vi") return raw;
  }
  return DEFAULT_LANGUAGE;
}

/** Applies a worker or Settings screen language value into the reactive `appLanguage` signal. */
export function applyLanguage(v: unknown): AppLanguage {
  const next = normalizeLanguage(v);
  if (appLanguage() !== next) appLanguage.set(next);
  return next;
}

/** Resets language to `"vi"` (tests and disconnect). */
export function resetLanguage(): void {
  appLanguage.set(DEFAULT_LANGUAGE);
}

const NAV_LABELS: Record<AppLanguage, Record<RouteId, string>> = {
  vi: {
    dashboard: "Tổng quan",
    scraper: "Thu thập Maps",
    leads: "Khách hàng",
    categories: "Danh mục",
    conversation: "Hội thoại",
    campaign_center: "Chiến dịch",
    template_center: "Thư viện Mẫu",
    facebook_hub: "Facebook",
    outreach: "Zalo Outreach",
    whatsapp_outreach: "WhatsApp",
    email_outreach: "Email",
    pipeline: "Pipeline",
    contacts: "Danh bạ",
    settings: "Cài đặt",
  },
  en: {
    dashboard: "Dashboard",
    scraper: "Maps Scraper",
    leads: "Leads",
    categories: "Categories",
    conversation: "Conversations",
    campaign_center: "Campaigns",
    template_center: "Templates",
    facebook_hub: "Facebook",
    outreach: "Zalo Outreach",
    whatsapp_outreach: "WhatsApp",
    email_outreach: "Email",
    pipeline: "Pipeline",
    contacts: "Contacts",
    settings: "Settings",
  },
};

/** Sidebar label for a navigation route in the active language. */
export function navLabel(id: RouteId, lang: AppLanguage = appLanguage()): string {
  return NAV_LABELS[lang][id] ?? NAV_LABELS.vi[id];
}

const DICT = {
  vi: {
    // Shell sidebar
    "shell.updatePrefix": "Cập nhật",
    "shell.updateRestart": "Cài lại",
    "shell.updateTooltip": "Xem thông tin cập nhật",
    "shell.updateA11y": "Có bản cập nhật mới",
    "shell.license": "Bản quyền",
    "shell.licenseA11y": "Bản quyền & HWID",
    "shell.licenseTooltip": "Quản lý bản quyền & HWID",
    "shell.licenseActive": "Đã kích hoạt",
    "shell.licenseNeedActivation": "Cần kích hoạt",
    "shell.licenseHwid": "HWID & Bản quyền",
    "tray.open": "Mở RSale",
    "tray.dnd": "Không làm phiền (DND)",
    "tray.quit": "Thoát RSale",
    // Settings screen
    "settings.title": "Cài đặt",
    "settings.tabGroup": "Nhóm cài đặt",
    "settings.tabGeneral": "Chung",
    "settings.tabAccounts": "Tài khoản kênh",
    "settings.notif.heading": "Thông báo",
    "settings.notif.enabled": "Thông báo trên máy tính",
    "settings.notif.sound": "Âm thanh",
    "settings.notif.privacy": "Chế độ riêng tư (ẩn nội dung tin nhắn)",
    "settings.notif.muteGroups": "Tắt thông báo nhóm",
    "settings.tray.closeToTray": "Đóng cửa sổ thì thu về khay",
    "settings.tray.dnd": "Không làm phiền",
    "settings.notif.test": "Gửi thử",
    "settings.tray.dndBanner": "Đang bật Không làm phiền.",
    "settings.currency.heading": "Tiền tệ",
    "settings.currency.ratePlaceholder": "Tỷ giá USD → VND",
    "settings.currency.save": "Lưu",
    "settings.language.heading": "Ngôn ngữ",
    "settings.language.hint": "Lựa chọn được lưu trên máy này.",
    "settings.autostart.heading": "Khởi động cùng máy",
    "settings.chat.heading": "Giao diện hội thoại",
    "settings.chat.pattern": "Hình nền hoạ tiết trong khung chat (rất nhạt)",
    "settings.chat.patternHint": "Tắt để dùng nền phẳng.",
    "settings.chat.showRecalledOriginal": "Hiển thị nội dung gốc của tin đã thu hồi",
    "settings.chat.showRecalledOriginalHint": "Hiển thị nội dung trước khi thu hồi ở dạng chữ in nghiêng gạch ngang để tiện đối soát CRM; tắt khi chia sẻ màn hình.",
    "settings.autostart.label": "Mở RSale khi đăng nhập máy tính",
    "settings.autostart.unsupported": "Chưa hỗ trợ trên hệ điều hành này.",
    "settings.update.heading": "Cập nhật",
    "settings.update.install": "Tải và cài",
    "settings.update.check": "Kiểm tra cập nhật",
    "settings.engine.heading": "Engine kênh",
    "settings.engine.stop": "Dừng",
    "settings.engine.retry": "Thử lại",
    "settings.engine.start": "Khởi động",
    "settings.storage.heading": "Quản lý dung lượng",
    "settings.storage.refresh": "Làm mới dung lượng",
    "settings.storage.total": "Tổng dung lượng",
    "settings.storage.reclaimable": "Có thể dọn an toàn",
    "settings.storage.empty": "Chưa có dữ liệu dung lượng trên máy này.",
    "settings.storage.loadError": "Chưa đọc được thông tin dung lượng. Kiểm tra dịch vụ nền rồi thử lại.",
    "settings.storage.unsupported": "Phiên bản dịch vụ nền hiện tại chưa hỗ trợ quản lý dung lượng. Cập nhật RSale để sử dụng tính năng này.",
    "settings.storage.cat.database": "Cơ sở dữ liệu & Phiên",
    "settings.storage.cat.media": "Media đã tải",
    "settings.storage.cat.thumbs": "Ảnh thu nhỏ",
    "settings.storage.cat.scraperProfiles": "Hồ sơ thu thập Maps",
    "settings.storage.cat.otherCache": "Bộ nhớ đệm khác",
    "settings.storage.filesUnit": "tệp",
    "settings.storage.mediaRedownloadNote": "có thể tải lại an toàn",
    "settings.storage.limitHeading": "Hạn mức bộ nhớ đệm Media",
    "settings.storage.limitHint": "Tự động giải phóng tệp cũ nhất khi bộ nhớ đệm media vượt mức đã chọn.",
    "settings.storage.limit500m": "500 MB",
    "settings.storage.limit1g": "1 GB",
    "settings.storage.limit2g": "2 GB",
    "settings.storage.limitUnlimited": "Không giới hạn",
    "settings.storage.limitSaved": "Đã lưu hạn mức bộ nhớ đệm",
    "settings.storage.limitSavedEvictedPrefix": "Đã lưu hạn mức và tự giải phóng",
    "settings.storage.limitError": "Không lưu được hạn mức bộ nhớ đệm. Thử lại nhé.",
    "settings.storage.clearButton": "Dọn bộ nhớ đệm",
    "settings.storage.clearModalTitle": "Dọn bộ nhớ đệm",
    "settings.storage.clearModalIntro": "Chọn các phạm vi bộ nhớ đệm muốn giải phóng:",
    "settings.storage.scope.thumbs": "Ảnh thu nhỏ",
    "settings.storage.scope.openCache": "Tệp tạm xem nhanh",
    "settings.storage.scope.scraperProfiles": "Hồ sơ thu thập Maps đã xong",
    "settings.storage.scope.oldLogs": "Nhật ký cũ",
    "settings.storage.scope.redownloadableMedia": "Media đã tải có thể tải lại",
    "settings.storage.scope.redownloadableMediaHint": "Sẽ tự tải lại khi mở tin nhắn.",
    "settings.storage.estimateLabel": "Ước tính sẽ giải phóng",
    "settings.storage.safetyNotice": "Không xoá cơ sở dữ liệu, tin nhắn, phiên Zalo/WhatsApp/Telegram hay tệp chưa tải lên máy chủ.",
    "settings.storage.clearCancel": "Huỷ",
    "settings.storage.clearConfirm": "Xác nhận dọn",
    "settings.storage.clearing": "Đang dọn…",
    "settings.storage.clearSelectOne": "Chọn ít nhất một phạm vi để dọn.",
    "settings.storage.clearDonePrefix": "Đã giải phóng",
    "settings.storage.clearError": "Không dọn được bộ nhớ đệm. Thử lại nhé.",
    // Dashboard screen
    "dashboard.title": "Tổng quan",
    "dashboard.refresh": "Làm mới",
    "dashboard.loading": "Đang tải…",
    "dashboard.kpiRevenue": "Doanh thu đã chốt",
    "dashboard.kpiWon": "Deal đã thắng",
    "dashboard.kpiLeads": "Lead đang mở",
    "dashboard.kpiPipeline": "Giá trị pipeline",
    "dashboard.stageDistribution": "Phân bố theo giai đoạn",
    "dashboard.openDeals": "Deal đang mở",
    "dashboard.recentActivity": "Hoạt động gần đây",
    "dashboard.periodAll": "Tất cả",
    "dashboard.period30": "30 ngày",
    "dashboard.period90": "90 ngày",
    "dashboard.periodYear": "Năm nay",
    // Pipeline screen
    "pipeline.title": "Pipeline",
    "pipeline.createDeal": "Tạo deal",
    "pipeline.searchPlaceholder": "Tìm deal, khách, công ty…",
    "pipeline.loadMore": "Tải thêm deal",
    // Leads screen
    "leads.title": "Khách hàng",
    "leads.addLead": "Thêm khách",
    "leads.searchPlaceholder": "Tìm tên, công ty, SĐT…",
    "leads.categoryLabel": "Danh mục",
    "leads.all": "Tất cả",
    "leads.clearFilters": "Bỏ lọc",
    "leads.import": "Nhập tệp",
    "leads.export": "Xuất CSV",
    "leads.refresh": "Làm mới",
  },
  en: {
    // Shell sidebar
    "shell.updatePrefix": "Update",
    "shell.updateRestart": "Restart",
    "shell.updateTooltip": "View update details",
    "shell.updateA11y": "Update available",
    "shell.license": "License",
    "shell.licenseA11y": "License & HWID",
    "shell.licenseTooltip": "Manage license & HWID",
    "shell.licenseActive": "Active",
    "shell.licenseNeedActivation": "Activation needed",
    "shell.licenseHwid": "HWID & License",
    "tray.open": "Open RSale",
    "tray.dnd": "Do Not Disturb (DND)",
    "tray.quit": "Quit RSale",
    // Settings screen
    "settings.title": "Settings",
    "settings.tabGroup": "Settings sections",
    "settings.tabGeneral": "General",
    "settings.tabAccounts": "Channel Accounts",
    "settings.notif.heading": "Notifications",
    "settings.notif.enabled": "Desktop notifications",
    "settings.notif.sound": "Sound",
    "settings.notif.privacy": "Privacy mode (hide message preview & sender)",
    "settings.notif.muteGroups": "Mute group chats",
    "settings.tray.closeToTray": "Minimize to tray on close",
    "settings.tray.dnd": "Do Not Disturb",
    "settings.notif.test": "Send test",
    "settings.tray.dndBanner": "Do Not Disturb is on.",
    "settings.currency.heading": "Currency",
    "settings.currency.ratePlaceholder": "USD → VND exchange rate",
    "settings.currency.save": "Save",
    "settings.language.heading": "Language",
    "settings.language.hint": "Preference saved on this device.",
    "settings.autostart.heading": "Launch at Login",
    "settings.chat.heading": "Conversation look",
    "settings.chat.pattern": "Doodle pattern behind the chat (very faint)",
    "settings.chat.patternHint": "Turn off for a flat background.",
    "settings.chat.showRecalledOriginal": "Show original content of recalled messages",
    "settings.chat.showRecalledOriginalHint": "Show text before recall in italic strikethrough for CRM review; turn off when screen-sharing.",
    "settings.autostart.label": "Open RSale when signing in",
    "settings.autostart.unsupported": "Not supported on this operating system.",
    "settings.update.heading": "Updates",
    "settings.update.install": "Download & install",
    "settings.update.check": "Check for updates",
    "settings.engine.heading": "Channel Engine",
    "settings.engine.stop": "Stop",
    "settings.engine.retry": "Retry",
    "settings.engine.start": "Start",
    "settings.storage.heading": "Storage Management",
    "settings.storage.refresh": "Refresh storage",
    "settings.storage.total": "Total used",
    "settings.storage.reclaimable": "Safely reclaimable",
    "settings.storage.empty": "No storage data on this device yet.",
    "settings.storage.loadError": "Could not load storage usage. Check the background service and try again.",
    "settings.storage.unsupported": "This background service version does not support storage management yet. Update RSale to use this feature.",
    "settings.storage.cat.database": "Database & Sessions",
    "settings.storage.cat.media": "Downloaded Media",
    "settings.storage.cat.thumbs": "Thumbnails",
    "settings.storage.cat.scraperProfiles": "Maps Scraper Profiles",
    "settings.storage.cat.otherCache": "Other Cache",
    "settings.storage.filesUnit": "files",
    "settings.storage.mediaRedownloadNote": "can be safely re-downloaded",
    "settings.storage.limitHeading": "Media Cache Limit",
    "settings.storage.limitHint": "Automatically evicts the oldest cached files when media exceeds the chosen limit.",
    "settings.storage.limit500m": "500 MB",
    "settings.storage.limit1g": "1 GB",
    "settings.storage.limit2g": "2 GB",
    "settings.storage.limitUnlimited": "Unlimited",
    "settings.storage.limitSaved": "Media cache limit saved",
    "settings.storage.limitSavedEvictedPrefix": "Limit saved and automatically freed",
    "settings.storage.limitError": "Could not save media cache limit. Please try again.",
    "settings.storage.clearButton": "Clear Cache",
    "settings.storage.clearModalTitle": "Clear Cache",
    "settings.storage.clearModalIntro": "Choose which cache scopes to free:",
    "settings.storage.scope.thumbs": "Thumbnails",
    "settings.storage.scope.openCache": "Quick-view temporary files",
    "settings.storage.scope.scraperProfiles": "Completed Maps scraper profiles",
    "settings.storage.scope.oldLogs": "Old logs",
    "settings.storage.scope.redownloadableMedia": "Re-downloadable downloaded media",
    "settings.storage.scope.redownloadableMediaHint": "Will automatically re-download when opening messages.",
    "settings.storage.estimateLabel": "Estimated to free",
    "settings.storage.safetyNotice": "Does not delete the database, messages, Zalo/WhatsApp/Telegram sessions, or files not yet uploaded.",
    "settings.storage.clearCancel": "Cancel",
    "settings.storage.clearConfirm": "Clear Cache",
    "settings.storage.clearing": "Clearing…",
    "settings.storage.clearSelectOne": "Select at least one scope to clear.",
    "settings.storage.clearDonePrefix": "Freed",
    "settings.storage.clearError": "Could not clear cache. Please try again.",
    // Dashboard screen
    "dashboard.title": "Dashboard",
    "dashboard.refresh": "Refresh",
    "dashboard.loading": "Loading…",
    "dashboard.kpiRevenue": "Closed Revenue",
    "dashboard.kpiWon": "Won Deals",
    "dashboard.kpiLeads": "Open Leads",
    "dashboard.kpiPipeline": "Pipeline Value",
    "dashboard.stageDistribution": "Stage Distribution",
    "dashboard.openDeals": "Open Deals",
    "dashboard.recentActivity": "Recent Activity",
    "dashboard.periodAll": "All time",
    "dashboard.period30": "30 days",
    "dashboard.period90": "90 days",
    "dashboard.periodYear": "This year",
    // Pipeline screen
    "pipeline.title": "Pipeline",
    "pipeline.createDeal": "New deal",
    "pipeline.searchPlaceholder": "Search deals, leads, companies…",
    "pipeline.loadMore": "Load more deals",
    // Leads screen
    "leads.title": "Leads",
    "leads.addLead": "Add lead",
    "leads.searchPlaceholder": "Search name, company, phone…",
    "leads.categoryLabel": "Category",
    "leads.all": "All",
    "leads.clearFilters": "Clear filters",
    "leads.import": "Import",
    "leads.export": "Export CSV",
    "leads.refresh": "Refresh",
  },
} as const;

export type I18nKey = keyof typeof DICT.vi;

/** Returns the localized string for `key` in the active language. */
export function t(key: I18nKey, lang: AppLanguage = appLanguage()): string {
  return DICT[lang][key] ?? DICT.vi[key];
}
