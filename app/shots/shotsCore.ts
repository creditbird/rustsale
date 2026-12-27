/**
 * Pure-TSX in-memory demo backend for `app/shots/ShotsApp.tsx`.
 *
 * Uses 100% synthetic sample data only (`0900000xxx` / `+84900000xxx`, `*.example.com`,
 * `1000000000000000xxx`, `120363000000000xxx@g.us`) with zero filesystem access,
 * zero external workers, and zero real user/customer data.
 */
import { configureCoreRuntime } from "../stores/core";
import { CoreError } from "../stores/coreError";
import { registerRulPort, setRouteAllForTests } from "../stores/coreRoute";
import { useEngineCaller } from "../stores/engineOps";
import { parseAccountIds, parseChannelSelection } from "../stores/inboxFilter";
import { inboxCounts, pageInbox, parseInboxQuery, type InboxRow } from "../stores/inboxPage";
import { cloneStorageSummary, defaultStorageSummary } from "../testkit/settingsOps";

interface DemoLead {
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

interface DemoDeal {
  id: number;
  lead_id: number;
  lead_name: string;
  title: string;
  value: number;
  currency: string;
  stage: string;
  created_at: string;
}

interface DemoMessage {
  id: number;
  conversationId: number;
  providerMessageId: string;
  channel: string;
  direction: string;
  contentType: string;
  textContent: string | null;
  mediaUrl: string | null;
  occurredAt: string;
  status: string;
  senderName: string | null;
  senderIdentity: string | null;
  senderExternalId: string | null;
  attachments: unknown[];
  reactions: unknown[];
}

interface DemoConversation {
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
  messages: DemoMessage[];
}

const DEMO_NOW = "2026-12-20T09:30:00.000Z";

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function lower(v: unknown): string {
  return typeof v === "string" ? v.toLowerCase() : "";
}

function createShotsDemoState() {
  const leads: DemoLead[] = [
    {
      id: 1,
      name: "Nguyễn Văn An",
      company: "Cà Phê Mẫu Sài Gòn",
      status: "Qualified",
      value: 45_000_000,
      last_activity: "2026-12-20T08:45:00.000Z",
      owner: "Minh Anh",
      email: "an.nguyen@demo-cafe.example.com",
      phone: "0900000001",
      about: "Chuỗi 4 cửa hàng cà phê, quan tâm gói CRM đa kênh.",
      address: "12 Đường Mẫu 1, Quận 1, TP.HCM",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 1,
      zalo_uid: "1000000000000000101",
      created_at: "2026-12-10T08:00:00.000Z",
    },
    {
      id: 2,
      name: "Trần Thị Bình",
      company: "Nha Khoa Demo An Bình",
      status: "Converted",
      value: 68_000_000,
      last_activity: "2026-12-19T14:20:00.000Z",
      owner: "Minh Anh",
      email: "binh.tran@demo-dental.example.com",
      phone: "0900000002",
      about: "Đã ký hợp đồng triển khai chăm sóc lịch hẹn qua Zalo & Email.",
      address: "45 Đường Mẫu 2, Quận 3, TP.HCM",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 1,
      zalo_uid: "1000000000000000102",
      created_at: "2026-12-08T09:15:00.000Z",
    },
    {
      id: 3,
      name: "Lê Quang Cường",
      company: "Spa Minh Họa Quận 1",
      status: "Contacted",
      value: 32_000_000,
      last_activity: "2026-12-20T07:10:00.000Z",
      owner: "Quốc Bảo",
      email: "cuong.le@demo-spa.example.com",
      phone: "0900000003",
      about: "Đã gửi demo lịch hẹn và tin nhắn chăm sóc sau liệu trình.",
      address: "88 Đường Mẫu 3, Quận 1, TP.HCM",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 0,
      zalo_uid: "1000000000000000103",
      created_at: "2026-12-12T10:30:00.000Z",
    },
    {
      id: 4,
      name: "Phạm Minh Đức",
      company: "Nội Thất Mẫu Việt",
      status: "Converted",
      value: 120_000_000,
      last_activity: "2026-12-18T16:40:00.000Z",
      owner: "Minh Anh",
      email: "duc.pham@demo-home.example.com",
      phone: "0900000004",
      about: "Khách hàng doanh nghiệp triển khai 6 tài khoản sale đa kênh.",
      address: "210 Đường Mẫu 4, TP. Thủ Đức, TP.HCM",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 1,
      zalo_uid: "1000000000000000104",
      created_at: "2026-12-05T11:00:00.000Z",
    },
    {
      id: 5,
      name: "Hoàng Thị Mai",
      company: "Khách Sạn Mẫu Biển Xanh",
      status: "Qualified",
      value: 85_000_000,
      last_activity: "2026-12-20T09:05:00.000Z",
      owner: "Quốc Bảo",
      email: "mai.hoang@demo-hotel.example.com",
      phone: "0900000005",
      about: "Đang đàm phán gói WhatsApp + Email tiếp cận khách quốc tế.",
      address: "15 Đường Mẫu 5, Hải Châu, Đà Nẵng",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 1,
      zalo_uid: "1000000000000000105",
      created_at: "2026-12-11T13:20:00.000Z",
    },
    {
      id: 6,
      name: "Vũ Thành Long",
      company: "Phòng Tập Mẫu Năng Động",
      status: "New",
      value: 25_000_000,
      last_activity: "2026-12-20T06:50:00.000Z",
      owner: "Thu Trang",
      email: "long.vu@demo-gym.example.com",
      phone: "0900000006",
      about: "Nguồn thu thập từ Google Maps, cần kiểm tra Zalo.",
      address: "99 Đường Mẫu 6, Cầu Giấy, Hà Nội",
      has_zalo: null,
      zalo_status: "UNTESTED",
      zalo_reached: 0,
      zalo_uid: null,
      created_at: "2026-12-19T15:00:00.000Z",
    },
    {
      id: 7,
      name: "Đặng Thu Hà",
      company: "Thẩm Mỹ Viện Mẫu Á Đông",
      status: "Converted",
      value: 54_000_000,
      last_activity: "2026-12-17T11:30:00.000Z",
      owner: "Thu Trang",
      email: "ha.dang@demo-beauty.example.com",
      phone: "0900000007",
      about: "Đã chốt gói tự động hoá Fanpage & bình luận Facebook Hub.",
      address: "34 Đường Mẫu 7, Hoàn Kiếm, Hà Nội",
      has_zalo: 1,
      zalo_status: "HAS_ZALO",
      zalo_reached: 1,
      zalo_uid: "1000000000000000107",
      created_at: "2026-12-04T08:30:00.000Z",
    },
    {
      id: 8,
      name: "Bùi Quốc Khánh",
      company: "Công Ty Mẫu Thương Mại",
      status: "Contacted",
      value: 40_000_000,
      last_activity: "2026-12-19T17:15:00.000Z",
      owner: "Quốc Bảo",
      email: "khanh.bui@demo-trade.example.com",
      phone: "0900000008",
      about: "Đang đánh giá chiến dịch gửi Cold Email B2B.",
      address: "72 Đường Mẫu 8, Bình Thạnh, TP.HCM",
      has_zalo: 0,
      zalo_status: "NO_ZALO",
      zalo_reached: 0,
      zalo_uid: null,
      created_at: "2026-12-14T09:45:00.000Z",
    },
  ];

  const categories = [
    { id: 1, name: "F&B - Quán cà phê", created_at: "2026-12-01T08:00:00.000Z" },
    { id: 2, name: "Nha khoa & Phòng khám", created_at: "2026-12-01T08:05:00.000Z" },
    { id: 3, name: "Spa & Thẩm mỹ", created_at: "2026-12-01T08:10:00.000Z" },
    { id: 4, name: "Nội thất & Xây dựng", created_at: "2026-12-01T08:15:00.000Z" },
    { id: 5, name: "Khách hàng doanh nghiệp", created_at: "2026-12-01T08:20:00.000Z" },
  ];

  const leadCategories = new Map<number, Set<number>>([
    [1, new Set([1, 5])],
    [2, new Set([2])],
    [3, new Set([3])],
    [4, new Set([4, 5])],
    [5, new Set([1, 5])],
    [6, new Set([3])],
    [7, new Set([2, 3])],
    [8, new Set([4, 5])],
  ]);

  const deals: DemoDeal[] = [
    { id: 1, lead_id: 2, lead_name: "Trần Thị Bình", title: "Gói CRM Nha khoa An Bình", value: 68_000_000, currency: "VND", stage: "Won", created_at: "2026-12-08T09:30:00.000Z" },
    { id: 2, lead_id: 4, lead_name: "Phạm Minh Đức", title: "Triển khai 6 kênh Nội Thất Mẫu Việt", value: 120_000_000, currency: "VND", stage: "Won", created_at: "2026-12-05T11:30:00.000Z" },
    { id: 3, lead_id: 5, lead_name: "Hoàng Thị Mai", title: "Gói WhatsApp & Email Biển Xanh", value: 85_000_000, currency: "VND", stage: "Negotiation", created_at: "2026-12-15T10:00:00.000Z" },
    { id: 4, lead_id: 1, lead_name: "Nguyễn Văn An", title: "Mở rộng 4 chi nhánh Cà Phê Mẫu", value: 45_000_000, currency: "VND", stage: "Proposal", created_at: "2026-12-16T09:00:00.000Z" },
    { id: 5, lead_id: 8, lead_name: "Bùi Quốc Khánh", title: "Chiến dịch Cold Email B2B Q1", value: 40_000_000, currency: "VND", stage: "Proposal", created_at: "2026-12-17T14:00:00.000Z" },
    { id: 6, lead_id: 3, lead_name: "Lê Quang Cường", title: "Demo chăm sóc khách hàng Spa Quận 1", value: 32_000_000, currency: "VND", stage: "Demo", created_at: "2026-12-18T11:20:00.000Z" },
    { id: 7, lead_id: 6, lead_name: "Vũ Thành Long", title: "Gói quản lý hội viên Phòng Tập Mẫu", value: 25_000_000, currency: "VND", stage: "Prospecting", created_at: "2026-12-19T16:10:00.000Z" },
  ];

  const activities = [
    { id: 1, lead_id: 1, lead_name: "Nguyễn Văn An", activity_type: "Zalo", content: "Đã gửi báo giá gói CRM 4 chi nhánh qua Zalo.", created_at: "2026-12-20T08:45:00.000Z", performed_by: "Minh Anh" },
    { id: 2, lead_id: 5, lead_name: "Hoàng Thị Mai", activity_type: "WhatsApp", content: "Xác nhận lịch họp chốt điều khoản gói khách sạn.", created_at: "2026-12-20T08:15:00.000Z", performed_by: "Quốc Bảo" },
    { id: 3, lead_id: 3, lead_name: "Lê Quang Cường", activity_type: "Call", content: "Tư vấn quy trình nhắn tin chăm sóc sau dịch vụ.", created_at: "2026-12-20T07:30:00.000Z", performed_by: "Quốc Bảo" },
    { id: 4, lead_id: 2, lead_name: "Trần Thị Bình", activity_type: "Note", content: "Hoàn tất ký hợp đồng và bàn giao tài khoản.", created_at: "2026-12-19T14:20:00.000Z", performed_by: "Minh Anh" },
    { id: 5, lead_id: 8, lead_name: "Bùi Quốc Khánh", activity_type: "Email", content: "Gửi bộ mẫu kịch bản Cold Email tham khảo.", created_at: "2026-12-19T11:00:00.000Z", performed_by: "Quốc Bảo" },
  ];

  const directAccounts = [
    { id: 1, channel: "zalo", providerAccountKey: "1000000000000000001", displayName: "Zalo Kinh Doanh Mẫu", label: "Kênh chính", colorTag: "blue", isDefault: true, connectionStatus: "connected" },
    { id: 2, channel: "whatsapp", providerAccountKey: "84900000090", displayName: "WA Kinh Doanh Mẫu", label: "Quốc tế", colorTag: "emerald", isDefault: true, connectionStatus: "connected" },
    { id: 3, channel: "facebook", providerAccountKey: "1000000000000000099", displayName: "Fanpage Cà Phê Mẫu", label: "Fanpage", colorTag: "indigo", isDefault: true, connectionStatus: "connected" },
    { id: 4, channel: "email", providerAccountKey: "email:sales@demo-corp.example.com", displayName: "Email Kinh Doanh Mẫu", label: "SMTP Chính", colorTag: "amber", isDefault: true, connectionStatus: "connected" },
  ];

  const zaloAccounts = [
    {
      accountKey: "1000000000000000001",
      account_key: "1000000000000000001",
      zalo_uid: "1000000000000000001",
      imei: "demo-zalo-imei-001",
      displayName: "Zalo Kinh Doanh Mẫu",
      display_name: "Zalo Kinh Doanh Mẫu",
      avatar: null,
      authStatus: "valid",
      auth_status: "valid",
      runtimeStatus: "connected",
      runtime_status: "connected",
      lastConnectedAt: DEMO_NOW,
      lastError: null,
    },
  ];

  const whatsappAccounts = [
    {
      id: 2,
      provider_account_key: "84900000090",
      display_name: "WA Kinh Doanh Mẫu",
      phone_number: "+84900000090",
      connection_status: "connected",
    },
  ];

  const emailAccounts = [
    {
      id: 4,
      channelAccountId: 4,
      legacySmtpServerId: 1,
      name: "Email Kinh Doanh Mẫu",
      label: "SMTP Chính",
      colorTag: "amber",
      isDefault: true,
      enabled: true,
      pausedAt: null,
      authType: "app_password",
      fromEmail: "sales@demo-corp.example.com",
      fromName: "Đội ngũ RSale Demo",
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      smtpSecurity: "STARTTLS",
      smtpUsername: "sales@demo-corp.example.com",
      imapEnabled: true,
      imapHost: "imap.example.com",
      imapPort: 993,
      imapSecurity: "TLS",
      imapUsername: "sales@demo-corp.example.com",
      syncFolders: ["INBOX", "Sent"],
      signatureText: "Trân trọng,\nĐội ngũ RSale Demo",
      hasPassword: true,
      connectionStatus: "connected",
      lastError: null,
      lastUidValidity: 1001,
      lastUid: 42,
    },
  ];

  const smtpServers = [
    {
      id: 1,
      name: "Email Kinh Doanh Mẫu",
      host: "smtp.example.com",
      port: 587,
      username: "sales@demo-corp.example.com",
      from_email: "sales@demo-corp.example.com",
      from_name: "Đội ngũ RSale Demo",
      security: "STARTTLS",
      created_at: "2026-12-01T08:00:00.000Z",
    },
  ];

  const conversations: DemoConversation[] = [
    {
      id: 1,
      channel: "zalo",
      channelAccountId: 1,
      accountKey: "1000000000000000001",
      externalThreadId: "1000000000000000101",
      title: "Nguyễn Văn An",
      kind: "direct",
      status: "active",
      lastMessageAt: "2026-12-20T09:12:00.000Z",
      unreadCount: 2,
      leadId: 1,
      identityId: 1,
      messages: [
        { id: 101, conversationId: 1, providerMessageId: "z-101", channel: "zalo", direction: "inbound", contentType: "text", textContent: "Chào bạn, bên mình muốn tìm hiểu gói quản lý tin nhắn cho 4 chi nhánh cà phê.", mediaUrl: null, occurredAt: "2026-12-20T08:50:00.000Z", status: "received", senderName: "Nguyễn Văn An", senderIdentity: "1000000000000000101", senderExternalId: "1000000000000000101", attachments: [], reactions: [] },
        { id: 102, conversationId: 1, providerMessageId: "z-102", channel: "zalo", direction: "outbound", contentType: "text", textContent: "Chào anh An, RSale hỗ trợ gom Zalo, WhatsApp, Facebook và Email về một màn hình chung kèm quản lý phễu bán hàng.", mediaUrl: null, occurredAt: "2026-12-20T08:55:00.000Z", status: "sent", senderName: "Bạn", senderIdentity: null, senderExternalId: null, attachments: [], reactions: [] },
        { id: 103, conversationId: 1, providerMessageId: "z-103", channel: "zalo", direction: "inbound", contentType: "text", textContent: "Tuyệt quá, gửi giúp mình báo giá chi tiết và lịch demo chiều nay nhé.", mediaUrl: null, occurredAt: "2026-12-20T09:12:00.000Z", status: "received", senderName: "Nguyễn Văn An", senderIdentity: "1000000000000000101", senderExternalId: "1000000000000000101", attachments: [], reactions: [] },
      ],
    },
    {
      id: 2,
      channel: "whatsapp",
      channelAccountId: 2,
      accountKey: "84900000090",
      externalThreadId: "84900000005@s.whatsapp.net",
      title: "Hoàng Thị Mai",
      kind: "direct",
      status: "active",
      lastMessageAt: "2026-12-20T09:04:00.000Z",
      unreadCount: 1,
      leadId: 5,
      identityId: 2,
      messages: [
        { id: 201, conversationId: 2, providerMessageId: "wa-201", channel: "whatsapp", direction: "inbound", contentType: "text", textContent: "Bên khách sạn đã xem bản đề xuất, 14h hôm nay mình trao đổi chốt nhé.", mediaUrl: null, occurredAt: "2026-12-20T09:04:00.000Z", status: "received", senderName: "Hoàng Thị Mai", senderIdentity: "84900000005@s.whatsapp.net", senderExternalId: "84900000005@s.whatsapp.net", attachments: [], reactions: [] },
      ],
    },
    {
      id: 3,
      channel: "facebook",
      channelAccountId: 3,
      accountKey: "1000000000000000099",
      externalThreadId: "1000000000000000203",
      title: "Lê Quang Cường",
      kind: "direct",
      status: "active",
      lastMessageAt: "2026-12-20T08:30:00.000Z",
      unreadCount: 0,
      leadId: 3,
      identityId: 3,
      messages: [
        { id: 301, conversationId: 3, providerMessageId: "fb-301", channel: "facebook", direction: "inbound", contentType: "text", textContent: "Mình vừa bình luận trên bài viết Fanpage, nhờ shop tư vấn thêm.", mediaUrl: null, occurredAt: "2026-12-20T08:25:00.000Z", status: "received", senderName: "Lê Quang Cường", senderIdentity: "1000000000000000203", senderExternalId: "1000000000000000203", attachments: [], reactions: [] },
        { id: 302, conversationId: 3, providerMessageId: "fb-302", channel: "facebook", direction: "outbound", contentType: "text", textContent: "Dạ em đã gửi thông tin chi tiết qua tin nhắn này ạ.", mediaUrl: null, occurredAt: "2026-12-20T08:30:00.000Z", status: "sent", senderName: "Bạn", senderIdentity: null, senderExternalId: null, attachments: [], reactions: [] },
      ],
    },
    {
      id: 4,
      channel: "email",
      channelAccountId: 4,
      accountKey: "email:sales@demo-corp.example.com",
      externalThreadId: "email-thread-demo-4",
      title: "Bùi Quốc Khánh",
      kind: "email_thread",
      status: "active",
      lastMessageAt: "2026-12-19T17:15:00.000Z",
      unreadCount: 0,
      leadId: 8,
      identityId: 4,
      messages: [
        { id: 401, conversationId: 4, providerMessageId: "em-401", channel: "email", direction: "outbound", contentType: "text", textContent: "Chào anh Khánh, gửi anh bộ tài liệu triển khai chiến dịch Email B2B mẫu.", mediaUrl: null, occurredAt: "2026-12-19T17:15:00.000Z", status: "sent", senderName: "Đội ngũ RSale Demo", senderIdentity: "sales@demo-corp.example.com", senderExternalId: "sales@demo-corp.example.com", attachments: [], reactions: [] },
      ],
    },
  ];

  const scraperJobs = [
    {
      id: "demo-job-1",
      version: 1,
      keyword: "Quán cà phê",
      location: "Quận 1, TP.HCM",
      status: "completed",
      stage: "cleanup",
      mode: "keyword",
      headless: true,
      businesses_discovered: 24,
      total_discovered: 24,
      total_qualified: 20,
      discovered_count: 24,
      qualified_count: 20,
      leads_created: 18,
      total_units: 6,
      processed_units: 6,
      failed_units: 0,
      last_error_message: null,
      action_required: null,
      started_at: "2026-12-20T08:00:00.000Z",
      created_at: "2026-12-20T08:00:00.000Z",
      units: [{ id: "u-1", job_id: "demo-job-1", unit_key: "quan-1", status: "completed", attempt_count: 1, last_error_kind: null, last_error_message: null, updated_at: DEMO_NOW }],
      places: [
        { id: "p-1", job_id: "demo-job-1", name: "Cà Phê Mẫu Sài Gòn", phone: "0900000101", email: "info@demo-cafe-1.example.com", address: "12 Đường Mẫu 1, Quận 1, TP.HCM", website: "https://demo-cafe-1.example.com", rating: 4.8, reviews_count: 120, detail_status: "completed", enrichment_status: "completed", import_status: "imported", dedup_key: "demo-job-1:1", source_unit_id: "u-1", created_at: DEMO_NOW },
        { id: "p-2", job_id: "demo-job-1", name: "Tiệm Cà Phê Minh Họa", phone: "0900000102", email: "hello@demo-cafe-2.example.com", address: "28 Đường Mẫu 2, Quận 1, TP.HCM", website: "https://demo-cafe-2.example.com", rating: 4.6, reviews_count: 85, detail_status: "completed", enrichment_status: "completed", import_status: "imported", dedup_key: "demo-job-1:2", source_unit_id: "u-1", created_at: DEMO_NOW },
        { id: "p-3", job_id: "demo-job-1", name: "Xưởng Rang Xay Demo", phone: "0900000103", email: "sales@demo-roast.example.com", address: "54 Đường Mẫu 3, Quận 1, TP.HCM", website: "https://demo-roast.example.com", rating: 4.7, reviews_count: 64, detail_status: "completed", enrichment_status: "completed", import_status: "pending", dedup_key: "demo-job-1:3", source_unit_id: "u-1", created_at: DEMO_NOW },
        { id: "p-4", job_id: "demo-job-1", name: "Quán Trà & Cà Phê Mẫu", phone: "0900000104", email: null, address: "79 Đường Mẫu 4, Quận 1, TP.HCM", website: null, rating: 4.5, reviews_count: 42, detail_status: "completed", enrichment_status: "pending", import_status: "duplicate", dedup_key: "demo-job-1:4", source_unit_id: "u-1", created_at: DEMO_NOW },
      ],
    },
    {
      id: "demo-job-2",
      version: 1,
      keyword: "Nha khoa",
      location: "Quận 3, TP.HCM",
      status: "paused",
      stage: "scraping",
      mode: "keyword",
      headless: true,
      businesses_discovered: 12,
      total_discovered: 12,
      total_qualified: 10,
      discovered_count: 12,
      qualified_count: 10,
      leads_created: 8,
      total_units: 8,
      processed_units: 5,
      failed_units: 0,
      last_error_message: null,
      action_required: null,
      started_at: "2026-12-19T14:00:00.000Z",
      created_at: "2026-12-19T14:00:00.000Z",
      units: [],
      places: [
        { id: "p-5", job_id: "demo-job-2", name: "Nha Khoa Demo An Bình", phone: "0900000105", email: "contact@demo-dental.example.com", address: "45 Đường Mẫu 2, Quận 3, TP.HCM", website: "https://demo-dental.example.com", rating: 4.9, reviews_count: 98, detail_status: "completed", enrichment_status: "completed", import_status: "imported", dedup_key: "demo-job-2:1", source_unit_id: "u-2", created_at: DEMO_NOW },
      ],
    },
    {
      id: "demo-job-3",
      version: 1,
      keyword: "Spa làm đẹp",
      location: "Hải Châu, Đà Nẵng",
      status: "completed",
      stage: "cleanup",
      mode: "grid",
      headless: true,
      businesses_discovered: 18,
      total_discovered: 18,
      total_qualified: 15,
      discovered_count: 18,
      qualified_count: 15,
      leads_created: 14,
      total_units: 9,
      processed_units: 9,
      failed_units: 0,
      last_error_message: null,
      action_required: null,
      started_at: "2026-12-18T10:30:00.000Z",
      created_at: "2026-12-18T10:30:00.000Z",
      units: [],
      places: [],
    },
  ];

  const fbAccounts = [
    {
      channelAccountId: 3,
      pageId: "1000000000000000099",
      pageName: "Cà Phê Mẫu Sài Gòn",
      avatarUrl: null,
      tokenStatus: "valid",
      grantedScopes: ["pages_manage_posts", "pages_read_engagement", "pages_messaging"],
      runtimeStatus: "connected",
      lastConnectedAt: DEMO_NOW,
      lastError: null,
      updatedAt: DEMO_NOW,
    },
  ];

  const fbPosts = [
    {
      id: 1,
      draft_group_id: "draft-demo-1",
      channel_account_id: 3,
      page_id: "1000000000000000099",
      post_type: "photo",
      message: "Ưu đãi đầu tuần: Giảm 20% combo cà phê rang xay tại Cà Phê Mẫu Sài Gòn. Bình luận 'MENU' để nhận bảng giá!",
      link_url: "https://demo-cafe.example.com/menu",
      media_paths: [],
      scheduling_mode: "meta",
      scheduled_publish_time: "2026-12-22T09:00:00.000Z",
      remote_post_id: null,
      status: "scheduled_on_meta",
      error_code: null,
      error_message: null,
      created_at: "2026-12-20T08:00:00.000Z",
      updated_at: "2026-12-20T08:00:00.000Z",
    },
    {
      id: 2,
      draft_group_id: "draft-demo-2",
      channel_account_id: 3,
      page_id: "1000000000000000099",
      post_type: "status",
      message: "Khai trương góc làm việc yên tĩnh tại chi nhánh Quận 1. Đặt bàn ngay hôm nay!",
      link_url: null,
      media_paths: [],
      scheduling_mode: "meta",
      scheduled_publish_time: "2026-12-19T08:00:00.000Z",
      remote_post_id: "1000000000000000301",
      status: "published",
      error_code: null,
      error_message: null,
      created_at: "2026-12-18T16:00:00.000Z",
      updated_at: "2026-12-19T08:01:00.000Z",
    },
  ];

  const fbAutomations = [
    {
      id: 1,
      channel_account_id: 3,
      page_id: "1000000000000000099",
      rule_name: "Tự động gửi bảng giá khi bình luận MENU",
      post_ids: ["1000000000000000301"],
      keywords: ["menu", "giá", "báo giá"],
      match_mode: "contains",
      auto_like: true,
      public_reply_template: "Cảm ơn bạn đã quan tâm! Shop vừa gửi bảng giá chi tiết trong tin nhắn nhé.",
      private_reply_template: "Chào bạn, gửi bạn thực đơn và ưu đãi mới nhất của Cà Phê Mẫu Sài Gòn.",
      is_enabled: true,
      created_at: "2026-12-18T10:00:00.000Z",
      updated_at: "2026-12-20T08:00:00.000Z",
    },
  ];

  const outreachTemplates = [
    {
      id: 1,
      name: "Chào hỏi & giới thiệu giải pháp CRM",
      content: "{Chào|Xin chào} {name}, bên mình là đội ngũ RSale Demo. Thấy {company} đang phát triển tốt, xin gửi anh/chị bản giới thiệu nhanh công cụ quản lý đa kênh nhé!",
      image_url: null,
      created_at: "2026-12-10T09:00:00.000Z",
    },
    {
      id: 2,
      name: "Nhắc lịch demo & gửi ưu đãi Q1",
      content: "Chào {name}, em gửi lại link tài liệu hướng dẫn và bảng giá ưu đãi dành riêng cho {company}.",
      image_url: null,
      created_at: "2026-12-15T11:30:00.000Z",
    },
  ];

  const waCampaigns = [
    {
      id: 1,
      name: "Chiến dịch giới thiệu dịch vụ Khách sạn & Spa Q1",
      template_id: null,
      status: "running",
      total_recipients: 120,
      sent_count: 86,
      delivered_count: 82,
      read_count: 61,
      failed_count: 2,
      skipped_count: 2,
      assigned_account_ids: [2],
      rotation_strategy: "round_robin" as const,
      pause_reason: null,
      rate_limit_min_delay_secs: 25,
      rate_limit_max_delay_secs: 60,
      burst_limit_per_batch: 15,
      burst_pause_secs: 300,
      quiet_hours_enabled: true,
      quiet_hours_start: "21:00",
      quiet_hours_end: "08:00",
      timezone: "Asia/Ho_Chi_Minh",
      last_heartbeat_at: DEMO_NOW,
      started_at: "2026-12-20T08:00:00.000Z",
      completed_at: null,
      created_at: "2026-12-20T07:45:00.000Z",
      updated_at: DEMO_NOW,
    },
    {
      id: 2,
      name: "Chăm sóc khách hàng Nha khoa sau hợp đồng",
      template_id: null,
      status: "completed",
      total_recipients: 45,
      sent_count: 45,
      delivered_count: 44,
      read_count: 39,
      failed_count: 0,
      skipped_count: 1,
      assigned_account_ids: [2],
      rotation_strategy: "sticky" as const,
      pause_reason: null,
      rate_limit_min_delay_secs: 20,
      rate_limit_max_delay_secs: 45,
      burst_limit_per_batch: 10,
      burst_pause_secs: 180,
      quiet_hours_enabled: true,
      quiet_hours_start: "21:00",
      quiet_hours_end: "08:00",
      timezone: "Asia/Ho_Chi_Minh",
      last_heartbeat_at: "2026-12-18T16:00:00.000Z",
      started_at: "2026-12-18T09:00:00.000Z",
      completed_at: "2026-12-18T16:00:00.000Z",
      created_at: "2026-12-18T08:30:00.000Z",
      updated_at: "2026-12-18T16:00:00.000Z",
    },
  ];

  const emailTemplates = [
    {
      id: 1,
      name: "Thư giới thiệu giải pháp CRM đa kênh B2B",
      subject: "Giải pháp quản lý hội thoại đa kênh cho {{company}}",
      content: "Chào {{name}},\n\nĐội ngũ RSale Demo xin gửi tới {{company}} tài liệu tổng quan về hệ thống quản lý Zalo, WhatsApp, Facebook và Email trên một màn hình duy nhất.\n\nTrân trọng,\nRSale Demo",
      created_at: "2026-12-10T09:00:00.000Z",
    },
    {
      id: 2,
      name: "Gửi báo giá & đề xuất triển khai",
      subject: "Báo giá đề xuất triển khai RSale cho {{company}}",
      content: "Chào {{name}},\n\nCảm ơn anh/chị đã dành thời gian trao đổi. Em gửi kèm bảng đề xuất cấu hình và lộ trình triển khai mẫu cho {{company}}.\n\nTrân trọng,\nRSale Demo",
      created_at: "2026-12-14T14:00:00.000Z",
    },
  ];

  const quickTemplates = [
    { id: 1, shortcut: "/baogia", title: "Gửi bảng giá mẫu", bodyText: "Dạ em gửi bảng giá các gói dịch vụ tham khảo ạ.", category: "Bán hàng", isActive: true, usageCount: 18, createdAt: DEMO_NOW, updatedAt: DEMO_NOW },
    { id: 2, shortcut: "/hen", title: "Xác nhận lịch demo", bodyText: "Dạ lịch demo đã được xác nhận, hẹn gặp anh/chị đúng giờ ạ.", category: "Lịch hẹn", isActive: true, usageCount: 12, createdAt: DEMO_NOW, updatedAt: DEMO_NOW },
  ];

  const storage = cloneStorageSummary(defaultStorageSummary());

  function toInboxRows(): InboxRow[] {
    return conversations.map((c) => {
      const last = c.messages[c.messages.length - 1];
      const lead = c.leadId !== null ? leads.find((l) => l.id === c.leadId) : undefined;
      const lastInbound = [...c.messages].reverse().find((m) => m.direction === "inbound");
      return {
        key: c.leadId !== null ? `lead:${c.leadId}` : `identity:${c.identityId}`,
        kind: c.leadId !== null ? "customer" : "unknown",
        title: lead?.name ?? c.title,
        leadId: c.leadId,
        identityId: c.identityId,
        conversationId: c.id,
        primaryConversationId: c.id,
        lastMessagePreview: last?.textContent ?? null,
        lastMessageAt: c.lastMessageAt,
        unreadCount: c.unreadCount,
        channels: [{
          channel: c.channel,
          conversationId: c.id,
          accountKey: c.accountKey,
          unreadCount: c.unreadCount,
          lastMessageAt: c.lastMessageAt,
          externalThreadId: c.externalThreadId,
        }],
        replyTargets: [{
          conversationId: c.id,
          channel: c.channel,
          accountKey: c.accountKey,
          displayName: lead?.name ?? c.title,
          conversationKind: c.kind,
          lastInboundAt: lastInbound?.occurredAt ?? c.lastMessageAt,
        }],
      };
    });
  }

  function filterLeads(q: Record<string, unknown>): DemoLead[] {
    const search = lower(q.search ?? q.search_query ?? "").trim();
    const status = typeof q.status === "string" && q.status !== "" && q.status !== "All" ? q.status : null;
    const owner = typeof q.owner === "string" && q.owner !== "" && q.owner !== "All" ? q.owner : null;
    const categoryId = typeof q.categoryId === "number" ? q.categoryId : typeof q.category_id === "number" ? q.category_id : null;
    const hasEmail = q.hasEmail === true || q.has_email === true;
    const hasPhone = q.hasPhone === true || q.has_phone === true;
    const hasZalo = q.hasZalo === true || q.has_zalo === true;
    return leads.filter((l) => {
      if (search !== "") {
        const hay = `${l.name} ${l.company} ${l.email ?? ""} ${l.phone ?? ""} ${l.owner}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      if (status !== null && l.status !== status) return false;
      if (owner !== null && l.owner !== owner) return false;
      if (categoryId !== null && !leadCategories.get(l.id)?.has(categoryId)) return false;
      if (hasEmail && !l.email) return false;
      if (hasPhone && !l.phone) return false;
      if (hasZalo && l.has_zalo !== 1) return false;
      return true;
    });
  }

  function paginate<T>(rows: T[], cursor: unknown, limit: unknown) {
    const size = typeof limit === "number" && limit > 0 ? Math.min(Math.trunc(limit), 200) : 50;
    const offset = typeof cursor === "string" && cursor !== "" ? Number(cursor) || 0 : typeof cursor === "number" ? cursor : 0;
    const items = rows.slice(offset, offset + size);
    const nextCursor = offset + size < rows.length ? String(offset + size) : null;
    return { items, total: rows.length, nextCursor };
  }

  function dispatch(key: string, args: unknown[]): unknown {
    switch (key) {
      case "Engine.license.status":
      case "Engine.license.refresh":
        return {
          configured: false,
          verified: true,
          hardware: { hardware_id: "DEMO-HWID-0001", hostname: "rsale-demo", os_info: "Linux x86_64" },
          user: { email: "demo@example.com" },
          verification: { plan_id: "pro", expires_at: "2027-12-31T00:00:00Z" },
          devices: [],
          active_payment: null,
          polling: false,
        };
      case "Engine.license.plans":
        return { plans: [], fallback: true };

      case "Leads.page": {
        const rows = filterLeads(asObj(args[0]));
        return paginate(rows, args[1], args[2]);
      }
      case "Leads.details":
        return leads.find((l) => l.id === Number(args[0])) ?? null;
      case "Leads.owners":
        return [...new Set(leads.map((l) => l.owner))];
      case "Leads.byIds": {
        const ids = new Set((Array.isArray(args[0]) ? args[0] : []).map(Number));
        return { items: leads.filter((l) => ids.has(l.id)) };
      }
      case "LeadsMore.list":
        return [...leads];
      case "LeadsMore.activities":
        return activities.filter((a) => a.lead_id === Number(args[0]));
      case "LeadsMore.recentActivities":
        return activities.slice(0, typeof args[0] === "number" ? args[0] : 5);
      case "LeadsMore.outreachPage": {
        const q = asObj(args[0]);
        const channel = String(q.channel ?? "");
        const rows = filterLeads(q).filter((l) => (channel === "email" ? Boolean(l.email) : Boolean(l.phone)));
        return paginate(rows, args[1], args[2]);
      }
      case "LeadsMore.outreachIds": {
        const q = asObj(args[0]);
        const channel = String(q.channel ?? "");
        return filterLeads(q).filter((l) => (channel === "email" ? Boolean(l.email) : Boolean(l.phone))).map((l) => l.id);
      }

      case "Deals.list":
        return [...deals];

      case "Categories.list":
        return [...categories];
      case "Categories.forLead": {
        const ids = leadCategories.get(Number(args[0]));
        return ids ? categories.filter((c) => ids.has(c.id)) : [];
      }
      case "Categories.leads": {
        const cid = Number(args[0]);
        return leads.filter((l) => leadCategories.get(l.id)?.has(cid));
      }

      case "Conversations.inboxPage": {
        const parsed = parseInboxQuery(args[0] ?? {});
        return pageInbox(toInboxRows(), parsed, typeof args[1] === "string" ? args[1] : null, typeof args[2] === "number" ? args[2] : 50);
      }
      case "Conversations.inboxCounts":
        return inboxCounts(
          toInboxRows(),
          typeof args[0] === "string" ? args[0] : null,
          parseChannelSelection(args[1]),
          parseAccountIds(args[2]),
        );
      case "Conversations.timeline": {
        const c = conversations.find((x) => x.id === Number(args[0]));
        const items = c ? [...c.messages] : [];
        return { items, messages: items, nextCursor: null, hasMore: false };
      }
      case "Conversations.markRead":
        return null;
      case "Conversations.directChatAccounts":
        return [...directAccounts];
      case "ConversationActions.contactTimeline": {
        const leadId = Number(args[0]);
        const items = conversations.filter((c) => c.leadId === leadId).flatMap((c) => c.messages);
        return { items, messages: items, nextCursor: null, hasMore: false };
      }
      case "ConversationActions.identityTimeline": {
        const identityId = Number(args[0]);
        const items = conversations.filter((c) => c.identityId === identityId).flatMap((c) => c.messages);
        return { items, messages: items, nextCursor: null, hasMore: false };
      }
      case "ConversationActions.pinnedMessages":
        return [];
      case "ConversationActions.quickTemplates":
        return [...quickTemplates];
      case "ConversationNetwork.whatsappAccounts":
        return [...whatsappAccounts];
      case "ConversationNetwork.groupMembers":
        return [];
      case "ConversationNetwork.attachmentThumbnail":
      case "ConversationNetwork.attachmentMediaDataUrl":
        return null;

      case "Templates.list":
      case "Templates.folders":
        return [];
      case "Templates.emailTemplates":
        return [...emailTemplates];
      case "Templates.smtpAccounts":
        return [...smtpServers];

      case "Campaigns.outreachTemplates":
        return [...outreachTemplates];
      case "Campaigns.whatsappCampaigns":
        return [...waCampaigns];
      case "Campaigns.whatsappCampaign":
        return waCampaigns.find((c) => c.id === Number(args[0])) ?? null;
      case "Campaigns.whatsappCampaignRecipients":
        return [];
      case "Campaigns.unifiedCampaigns":
        return [];

      case "Settings.currency":
        return { base_currency: "VND", exchange_rate: 25000 };
      case "Settings.language":
        return { language: "vi" };
      case "Settings.notifications":
        return { enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false };
      case "Settings.tray":
        return { close_to_tray: false, dnd_enabled: false };
      case "Settings.autostart":
        return { enabled: false };
      case "Settings.storageSummary":
        return cloneStorageSummary(storage);

      case "Accounts.list":
      case "Accounts.health": {
        const opts = asObj(args[0]);
        const filterCh = typeof opts.channel === "string" && opts.channel.trim() !== "" ? opts.channel.trim().toLowerCase() : null;
        const items = directAccounts
          .filter((a) => filterCh === null || a.channel === filterCh)
          .map((a) => ({
            id: a.id,
            channelAccountId: a.id,
            channel: a.channel,
            providerAccountKey: a.providerAccountKey,
            displayName: a.displayName,
            label: a.label,
            colorTag: a.colorTag,
            isDefault: a.isDefault,
            enabled: true,
            pausedAt: null,
            proxyUrl: null,
            ratePolicyJson: "{}",
            healthJson: "{}",
            circuitState: "closed",
            cooldownUntil: null,
            circuitReasonVi: null,
            connectionStatus: a.connectionStatus,
            workerRunning: true,
            workerPid: 2000 + a.id,
            todayOutbound: 24,
            todayColdOutbound: 8,
            todayFailed: 0,
            status: "running",
            state: "running",
            pid: 2000 + a.id,
            restartCount: 0,
            backoffUntilMs: 0,
            lastSentAt: DEMO_NOW,
          }));
        if (key === "Accounts.health") {
          return { poolMax: 32, activeCount: items.length, ephemeralCount: 0, accounts: items };
        }
        return items;
      }

      case "Email.list":
        return [...emailAccounts];
      case "Zalo.accounts":
        return [...zaloAccounts];
      case "Ai.proposals":
        return [];

      case "Facebook.accounts":
        return [...fbAccounts];
      case "Facebook.scheduledPosts":
        return [...fbPosts];
      case "Facebook.commentAutomations":
        return [...fbAutomations];
      case "Facebook.commentLogs":
        return [];
      case "Facebook.pageHealth":
        return { status: "healthy", missing_scopes: [] };

      case "GoogleMaps.listJobs":
        return scraperJobs.map(({ units: _u, places: _p, ...rest }) => rest);
      case "GoogleMaps.getJob": {
        const found = scraperJobs.find((j) => j.id === String(args[0] ?? ""));
        if (!found) throw new CoreError("not_found", `Job ${String(args[0])} not found`);
        return { ...found, job: found };
      }
      case "GoogleMaps.resultsPage": {
        const found = scraperJobs.find((j) => j.id === String(args[0] ?? ""));
        return paginate(found ? found.places : [], args[2], args[3]);
      }
      case "GoogleMaps.runtimeStatus":
        return { installed: true, version: "146.0", ready: true };
      case "GoogleMapsMore.presetProvinces":
        return {
          "Thành phố Hồ Chí Minh": { minLat: 10.37, maxLat: 11.16, minLng: 106.36, maxLng: 107.03 },
          "Thành phố Hà Nội": { minLat: 20.56, maxLat: 21.38, minLng: 105.28, maxLng: 106.02 },
        };
      case "GoogleMapsMore.countries":
        return [{ code: "VN", name: "Vietnam" }, { code: "TH", name: "Thailand" }];
      case "GoogleMapsMore.countryStatus":
        return { country_code: String(args[0] ?? "VN"), state: "ready", record_count: 63, last_error: null };
      case "GoogleMapsMore.areas":
      case "GoogleMapsMore.searchAreas":
        return [];

      default:
        return null;
    }
  }

  return { dispatch };
}

/** Wires `core.ts`, `coreRoute.ts`, and `engineOps.ts` to the pure in-memory demo store. */
export function installShotsDemoCore(): void {
  const state = createShotsDemoState();
  configureCoreRuntime({
    readProcessDataDir: () => "/tmp/rsale-shots-demo",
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
}
