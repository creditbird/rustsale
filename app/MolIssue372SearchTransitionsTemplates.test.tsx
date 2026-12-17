/**
 * RS-V4 #372 — Molecular E2E & unit test suite (Daylight & Midnight):
 *   1. Quick-Clear `X` button on all search inputs (`app/ui/Input.tsx` + Leads, Pipeline,
 *      Templates, Outreach, WhatsApp Outreach, Categories, Conversation inbox — automatic coverage).
 *   2. Native UI-thread `transition duration-150 ease-out` polish across recipes & interactive UI
 *      controls (0 layout-size animations on virtualized `<List>` rows).
 *   3. Spacious Markdown Template Studio (`TemplatesScreen.tsx` 4 channels incl. legacy `"messenger"`,
 *      Email Subject, Markdown toolbar, 1-click CRM variable chips, char counter, 3 editor modes
 *      Edit / Preview / Split with native `<TextView selectable markdown={...} />`, list Markdown
 *      preview cards; plus `QuickTemplatesPanel.tsx` widened studio modal with Markdown tools & preview).
 */
import { expect, test } from "nsh/test";
import { Categories, Deals, Leads, Templates } from "./stores/coreBridge";
import { FIELD, POPUP_ITEM, PRESS, ROW, SEARCH_FIELD, TEXTAREA } from "./ui/recipes";
import {
  CHANNELS,
  MARKDOWN_TOOLS,
  TEMPLATE_VARIABLES,
  appendMarkdownSnippet,
  filterTemplatesList,
  normalizeTemplateChannel,
  renderTemplatePreviewMarkdown,
  templateChannelLabel,
  truncateMarkdownPreview,
  validate,
  type Template,
} from "./screens/TemplatesScreen";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import { eventually } from "./testing";

type App = Awaited<ReturnType<typeof openTestApp>>;
const has = (app: App, needle: string) => app.texts().some((t) => t.includes(needle));

function isolatedDir(tag: string): string {
  return `/tmp/rs-372-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

// =============================================================================
// 1. Pure helpers & UI-thread transition recipes (unit)
// =============================================================================

test("#372 unit: Template Studio pure helpers (4 channels, legacy messenger, Markdown snippets, search filter)", () => {
  expect(CHANNELS.map((c) => c.id)).toEqual(["zalo", "facebook", "whatsapp", "email"]);
  expect(CHANNELS.find((c) => c.id === "facebook")?.label).toBe("Facebook Messenger");
  expect(normalizeTemplateChannel("messenger")).toBe("facebook");
  expect(normalizeTemplateChannel("MESSENGER")).toBe("facebook");
  expect(normalizeTemplateChannel("zalo")).toBe("zalo");
  expect(templateChannelLabel("messenger")).toBe("Facebook Messenger");
  expect(templateChannelLabel("facebook")).toBe("Facebook Messenger");
  expect(templateChannelLabel("whatsapp")).toBe("WhatsApp");
  expect(templateChannelLabel("email")).toBe("Email");

  expect(MARKDOWN_TOOLS.map((m) => m.id)).toEqual([
    "bold", "italic", "underline", "strike", "h1", "h2", "list", "numbered", "quote", "code", "codeblock", "link",
  ]);
  expect(TEMPLATE_VARIABLES.map((v) => v.key)).toEqual([
    "ten_khach", "cong_ty", "so_dien_thoai", "sdt", "email", "dia_chi",
  ]);

  expect(appendMarkdownSnippet("", "**văn bản đậm**")).toBe("**văn bản đậm**");
  expect(appendMarkdownSnippet("Xin chào", "{{ten_khach}}")).toBe("Xin chào {{ten_khach}}");
  expect(appendMarkdownSnippet("Xin chào ", "{{cong_ty}}")).toBe("Xin chào {{cong_ty}}");
  expect(appendMarkdownSnippet("Mục 1", "- Mục danh sách", true)).toBe("Mục 1\n- Mục danh sách");
  expect(appendMarkdownSnippet("", "- Mục danh sách", true)).toBe("- Mục danh sách");

  expect(renderTemplatePreviewMarkdown("   ")).toContain("Chưa có nội dung");
  expect(renderTemplatePreviewMarkdown("**Báo giá**")).toBe("**Báo giá**");

  const longText = `Xin chào ${"🚀".repeat(240)}`;
  const truncated = truncateMarkdownPreview(longText, 30);
  expect(Array.from(truncated).length).toBeLessThanOrEqual(31);
  expect(truncated.endsWith("…")).toBe(true);

  const sample: Template[] = [
    { id: 1, name: "Chào Zalo", channel: "zalo", content: "Chào {{ten_khach}}", subject: null, usage_count: 0 },
    { id: 2, name: "Inbox FB cũ", channel: "messenger", content: "**Ưu đãi** Messenger", subject: null, usage_count: 1 },
    { id: 3, name: "Báo giá Email", channel: "email", content: "Chi tiết gói Pro", subject: "Báo giá Q4 {{cong_ty}}", usage_count: 2 },
    { id: 4, name: "Chăm sóc WA", channel: "whatsapp", content: "Nhắc lịch hẹn", subject: null, usage_count: 0 },
  ];
  expect(filterTemplatesList(sample, "", "all").length).toBe(4);
  expect(filterTemplatesList(sample, "", "facebook").map((x) => x.id)).toEqual([2]);
  expect(filterTemplatesList(sample, "Báo giá Q4", "all").map((x) => x.id)).toEqual([3]);
  expect(filterTemplatesList(sample, "Facebook Messenger", "all").map((x) => x.id)).toEqual([2]);
  expect(filterTemplatesList(sample, "không-tồn-tại", "all")).toEqual([]);

  expect(validate("", "abc")).not.toBeNull();
  expect(validate("Tên", "   ")).not.toBeNull();
  expect(validate("Tên", "Nội dung")).toBeNull();
});

test("#372 unit: shared recipes use UI-thread transition-colors duration-150 ease-out without layout animations", () => {
  const recipes = [PRESS, ROW, FIELD, TEXTAREA, SEARCH_FIELD, POPUP_ITEM];
  for (const recipe of recipes) {
    expect(recipe).toContain("transition-colors duration-150 ease-out");
    expect(recipe).not.toContain("transition-all");
  }
});

// =============================================================================
// 2. Quick-Clear `X` button across screens + Transitions (Daylight & Midnight)
// =============================================================================

for (const scheme of ["light", "dark"] as const) {
  test(`#372 (${scheme}): Quick-Clear X button across Leads, Pipeline, Categories, Outreach, WhatsApp & Conversation`, async () => {
    const dir = isolatedDir(`search-${scheme}`);
    await Demo.prepare(dir);
    await startTestCore(dir);
    await Demo.seed();

    const stamp = Date.now();
    const leadId = (await Leads.add({
      name: `Khách Clear ${stamp}`,
      company: `Công ty Clear ${stamp}`,
      phone: "0909888777",
      status: "New",
    })) as number;
    const catId = (await Categories.create(`Danh mục Clear ${stamp}`)) as number;
    await Deals.create({
      leadId,
      title: `Deal Clear ${stamp}`,
      value: 25_000_000,
      stage: "Prospecting",
      currency: "VND",
    });

    const app = await openTestApp({
      colorScheme: scheme,
      platform: "linux",
      width: 1280,
      height: 900,
    });

    // 1) LeadsScreen (`lead-search`, already passes `variant="search"`)
    await app.press("id:nav-leads");
    await app.waitFor("id:lead-search");
    expect(app.shows("id:lead-search-box")).toBe(true);
    expect(app.shows("id:lead-search-clear")).toBe(false);
    await app.type("id:lead-search", `Clear ${stamp}`);
    await app.waitFor("id:lead-search-clear");
    await app.waitUntil(() => has(app, `Khách Clear ${stamp}`));
    await app.press("id:lead-search-clear");
    await app.waitFor("id:lead-search-clear", { state: "gone" });

    // 2) PipelineScreen (`pipe-search` + modal `deal-lead`)
    await app.press("id:nav-pipeline");
    await app.waitFor("id:pipe-search");
    expect(app.shows("id:pipe-search-box")).toBe(true);
    expect(app.shows("id:pipe-search-clear")).toBe(false);
    await app.type("id:pipe-search", `Clear ${stamp}`);
    await app.waitFor("id:pipe-search-clear");
    await app.waitUntil(() => has(app, `Deal Clear ${stamp}`));
    await app.press("id:pipe-search-clear");
    await app.waitFor("id:pipe-search-clear", { state: "gone" });

    await app.press("id:pipe-create");
    await app.waitFor("id:deal-lead");
    expect(app.shows("id:deal-lead-box")).toBe(true);
    await app.type("id:deal-lead", "Clear");
    await app.waitFor("id:deal-lead-clear");
    await app.press("id:deal-lead-clear");
    await app.waitFor("id:deal-lead-clear", { state: "gone" });
    await app.press("Huỷ");
    await app.waitFor("id:deal-lead", { state: "gone" });

    // 3) CategoriesScreen (`cat-add-search`)
    await app.press("id:nav-categories");
    await app.waitFor(`id:cat-open-${catId}`);
    await app.press(`id:cat-open-${catId}`);
    await app.waitFor("id:cat-add-search");
    expect(app.shows("id:cat-add-search-box")).toBe(true);
    await app.type("id:cat-add-search", `Clear ${stamp}`);
    await app.waitFor("id:cat-add-search-clear");
    await app.press("id:cat-add-search-clear");
    await app.waitFor("id:cat-add-search-clear", { state: "gone" });

    // 4) OutreachScreen (`zalo-search` inside `OutreachLeads.tsx`)
    await app.press("id:nav-outreach");
    await app.waitFor("id:zalo-search");
    expect(app.shows("id:zalo-search-box")).toBe(true);
    await app.type("id:zalo-search", "Clear");
    await app.waitFor("id:zalo-search-clear");
    await app.press("id:zalo-search-clear");
    await app.waitFor("id:zalo-search-clear", { state: "gone" });

    // 5) WhatsAppOutreachScreen (`wa-search`)
    await app.press("id:nav-whatsapp_outreach");
    await app.waitFor("id:wa-search");
    expect(app.shows("id:wa-search-box")).toBe(true);
    await app.type("id:wa-search", "Chiến dịch thử");
    await app.waitFor("id:wa-search-clear");
    await app.press("id:wa-search-clear");
    await app.waitFor("id:wa-search-clear", { state: "gone" });

    // 6) ConversationScreen (`inbox-search` — upgraded automatically via `app/ui/Input.tsx`!)
    await app.press("id:nav-conversation");
    await app.waitFor("id:inbox-search");
    expect(app.shows("id:inbox-search-box")).toBe(true);
    await app.type("id:inbox-search", "Không khớp");
    await app.waitFor("id:inbox-search-clear");
    await app.press("id:inbox-search-clear");
    await app.waitFor("id:inbox-search-clear", { state: "gone" });
  });
}

// =============================================================================
// 3. Spacious Markdown Template Studio (`TemplatesScreen.tsx`) — Daylight & Midnight
// =============================================================================

for (const scheme of ["light", "dark"] as const) {
  test(`#372 (${scheme}): TemplatesScreen 4-channel filter, search clear, Email Subject, Markdown toolbar/vars & 3 modes`, async () => {
    const dir = isolatedDir(`templates-${scheme}`);
    await startTestCore(dir);

    const stamp = Date.now();
    // Seed a legacy "messenger" template + a Zalo template
    const legacyFbId = (await Templates.createTemplate({
      name: `Mẫu FB Legacy ${stamp}`,
      channel: "messenger",
      content: "**Khuyến mãi** qua Messenger cho {{ten_khach}}",
    })) as number;
    const zaloId = (await Templates.createTemplate({
      name: `Mẫu Zalo Gốc ${stamp}`,
      channel: "zalo",
      content: "Xin chào {{ten_khach}} từ *RSale*",
    })) as number;

    const app = await openTestApp({
      colorScheme: scheme,
      platform: "linux",
      width: 1280,
      height: 900,
    });
    await app.press("id:nav-template_center");
    await app.waitFor("id:tpl-add");
    await app.waitFor(`id:tpl-item-${legacyFbId}`);
    await app.waitFor(`id:tpl-item-${zaloId}`);

    // Legacy "messenger" renders "Facebook Messenger" badge and Markdown preview container
    expect(has(app, "Facebook Messenger")).toBe(true);
    expect(app.shows(`id:tpl-item-preview-${legacyFbId}`)).toBe(true);

    // Channel filter pills: Facebook includes legacy "messenger"
    await app.press("id:tpl-filter-channel-facebook");
    await app.waitFor(`id:tpl-item-${legacyFbId}`);
    await app.waitFor(`id:tpl-item-${zaloId}`, { state: "gone" });
    await app.press("id:tpl-filter-channel-all");
    await app.waitFor(`id:tpl-item-${zaloId}`);

    // Search bar with quick-clear X button + empty state
    expect(app.shows("id:tpl-search-box")).toBe(true);
    await app.type("id:tpl-search", "zzz-khong-co");
    await app.waitFor("id:tpl-search-clear");
    await app.waitFor("id:tpl-search-empty");
    await app.press("id:tpl-search-clear");
    await app.waitFor("id:tpl-search-clear", { state: "gone" });
    await app.waitFor(`id:tpl-item-${zaloId}`);

    // Open Add Studio Modal: default "split" mode shows BOTH tpl-body AND tpl-markdown-preview!
    await app.press("id:tpl-add");
    await app.waitFor("id:tpl-name");
    expect(app.shows("id:tpl-body")).toBe(true);
    expect(app.shows("id:tpl-markdown-preview")).toBe(true);
    expect(app.shows("id:tpl-channel-zalo")).toBe(true);
    expect(app.shows("id:tpl-channel-facebook")).toBe(true);
    expect(app.shows("id:tpl-channel-whatsapp")).toBe(true);
    expect(app.shows("id:tpl-channel-email")).toBe(true);
    expect(app.shows("id:tpl-subject")).toBe(false);

    const emailName = `Studio Email ${stamp}`;
    const emailSubject = `Báo giá {{cong_ty}} #${stamp}`;
    await app.type("id:tpl-name", emailName);
    await app.press("id:tpl-channel-email");
    await app.waitFor("id:tpl-subject");
    await app.type("id:tpl-subject", emailSubject);
    await app.waitFor("id:tpl-preview-subject");

    // Markdown toolbar buttons & 1-click CRM variable chips
    await app.press("id:tpl-md-bold");
    await app.press("id:tpl-md-italic");
    await app.press("id:tpl-md-list");
    await app.press("id:tpl-md-code");
    await app.press("id:tpl-md-link");
    await app.press("id:tpl-var-ten_khach");
    await app.press("id:tpl-var-cong_ty");
    await app.press("id:tpl-var-sdt");
    await app.press("id:tpl-var-email");
    await app.waitFor("id:tpl-char-count");
    expect(has(app, "ký tự")).toBe(true);

    // Switch modes: Edit -> Preview -> Split
    await app.press("id:tpl-mode-edit");
    await app.waitFor("id:tpl-markdown-preview", { state: "gone" });
    expect(app.shows("id:tpl-body")).toBe(true);

    await app.press("id:tpl-mode-preview");
    await app.waitFor("id:tpl-body", { state: "gone" });
    await app.waitFor("id:tpl-markdown-preview");

    await app.press("id:tpl-mode-split");
    await app.waitFor("id:tpl-body");
    await app.waitFor("id:tpl-markdown-preview");

    // Save email template & verify persisted subject + Markdown content
    await app.press("id:tpl-save");
    await eventually(async () =>
      ((await Templates.list(null)) as Template[]).some((t) => t.name === emailName),
    );
    const created = ((await Templates.list(null)) as Template[]).find((t) => t.name === emailName)!;
    expect(created.channel).toBe("email");
    expect(created.subject).toBe(emailSubject);
    expect(created.content).toContain("**văn bản đậm**");
    expect(created.content).toContain("{{ten_khach}}");
    expect(created.content).toContain("{{cong_ty}}");
    expect(created.content).toContain("{{sdt}}");
    expect(created.content).toContain("{{email}}");

    await app.waitFor(`id:tpl-item-${created.id}`);
    await app.waitFor(`id:tpl-item-subject-${created.id}`);
    await app.waitFor(`id:tpl-item-preview-${created.id}`);

    // Edit template & switch to Facebook Messenger channel
    await app.press(`id:tpl-edit-${created.id}`);
    await app.waitFor("id:tpl-name");
    await app.press("id:tpl-channel-facebook");
    await app.waitFor("id:tpl-subject", { state: "gone" });
    await app.press("id:tpl-save");
    await eventually(async () =>
      ((await Templates.list(null)) as Template[]).some((t) => t.id === created.id && t.channel === "facebook"),
    );
  });
}

// =============================================================================
// 4. QuickTemplatesPanel Markdown Studio & Clearable Search (Daylight & Midnight)
// =============================================================================

for (const scheme of ["light", "dark"] as const) {
  test(`#372 (${scheme}): QuickTemplateManagerModal Markdown toolbar, variables, preview & clearable search`, async () => {
    const dir = isolatedDir(`quick-tpl-${scheme}`);
    await Demo.prepare(dir);
    await startTestCore(dir);
    await Demo.seed();

    const quickTemplates: Array<{
      id: number;
      shortcut: string;
      title: string;
      bodyText: string;
      category: string | null;
      isActive: boolean;
      usageCount: number;
    }> = [
      {
        id: 1,
        shortcut: "bg",
        title: "Báo giá chuẩn",
        bodyText: "**Gói Pro**: 2.000.000đ/tháng",
        category: "Bán hàng",
        isActive: true,
        usageCount: 3,
      },
    ];
    let nextId = 2;

    const overrides: TestOverrides = {
      "ConversationActions.quickTemplates": () => quickTemplates.map((t) => ({ ...t })),
      "ConversationActions.createQuickTemplate": (input: {
        shortcut: string;
        title: string;
        bodyText: string;
        category?: string | null;
      }) => {
        const row = {
          id: nextId++,
          shortcut: input.shortcut,
          title: input.title,
          bodyText: input.bodyText,
          category: input.category ?? null,
          isActive: true,
          usageCount: 0,
        };
        quickTemplates.push(row);
        return row;
      },
    };

    const app = await openTestApp({
      colorScheme: scheme,
      platform: "linux",
      width: 1280,
      height: 900,
      overrides,
    });
    await app.press("id:nav-conversation");
    await app.waitFor("id:inbox-list");

    // Open first seeded conversation
    expect(app.shows("id:inbox-list")).toBe(true);
    await app.press("Jordan Smith");
    await app.waitFor("id:composer-templates-btn");

    // Open picker & test quick-clear on picker search
    await app.press("id:composer-templates-btn");
    await app.waitFor("id:quick-tpl-picker-search");
    expect(app.shows("id:quick-tpl-picker-search-box")).toBe(true);
    await app.type("id:quick-tpl-picker-search", "zzz-nope");
    await app.waitFor("id:quick-tpl-picker-search-clear");
    await app.waitFor("id:quick-tpl-picker-empty");
    await app.press("id:quick-tpl-picker-search-clear");
    await app.waitFor("id:quick-tpl-picker-search-clear", { state: "gone" });
    await app.waitFor("id:quick-tpl-item-1");

    // Open QuickTemplateManagerModal
    await app.press("id:manage-quick-templates-btn");
    await app.waitFor("id:qt-manager-search");
    expect(app.shows("id:qt-manager-search-box")).toBe(true);
    await app.type("id:qt-manager-search", "không-khớp");
    await app.waitFor("id:qt-manager-search-clear");
    await app.waitFor("id:qt-manager-empty");
    await app.press("id:qt-manager-search-clear");
    await app.waitFor("id:qt-manager-search-clear", { state: "gone" });
    await app.waitFor("id:qt-row-1");

    // Open Create form -> use Markdown toolbar + variable chips + preview toggle -> save
    await app.press("id:qt-add-btn");
    await app.waitFor("id:qt-form-shortcut");
    await app.type("id:qt-form-shortcut", "chao");
    await app.type("id:qt-form-title", "Lời chào Markdown");
    await app.press("id:qt-md-bold");
    await app.press("id:qt-var-ten_khach");
    await app.waitFor("id:qt-char-count");

    await app.press("id:qt-mode-preview");
    await app.waitFor("id:qt-markdown-preview");
    expect(app.shows("id:qt-form-body")).toBe(false);

    await app.press("id:qt-mode-edit");
    await app.waitFor("id:qt-form-body");
    await app.press("id:qt-form-save");
    await app.waitFor("id:qt-row-2");
    expect(quickTemplates.find((q) => q.id === 2)?.bodyText).toContain("**văn bản đậm**");
    expect(quickTemplates.find((q) => q.id === 2)?.bodyText).toContain("{{ten_khach}}");
  });
}
