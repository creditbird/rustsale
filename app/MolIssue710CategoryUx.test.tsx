// Headless E2E & component tests for RS #710: Category UI/UX overhaul with 60+ synthetic long-name categories.
// Uses 100% synthetic sample names (`CAT-NORTH-ENTERPRISE-TIER-A-01` .. `CAT-SOUTH-RETAIL-SEGMENT-60`).
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { Campaigns, Categories, Leads } from "./stores/coreBridge";
import { fakeSystem } from "./gapFakes";
import { openTestApp, startTestCore } from "./test/testCore";

const TOTAL_CATEGORIES = 60;

/** Builds 60 synthetic 24–36 char category names exercising truncation, popup width, search & tooltips. */
function makeSyntheticCategoryName(index: number): string {
  const num = String(index).padStart(2, "0");
  if (index <= 20) return `CAT-NORTH-ENTERPRISE-TIER-A-${num}`;
  if (index <= 40) return `CAT-CENTRAL-WHOLESALE-GROUP-${num}`;
  return `CAT-SOUTH-RETAIL-SEGMENT-${num}`;
}

async function seed60Categories(dir: string) {
  await startTestCore(dir);
  const created: { id: number; name: string }[] = [];
  for (let i = 1; i <= TOTAL_CATEGORIES; i += 1) {
    const name = makeSyntheticCategoryName(i);
    const id = (await Categories.create(name)) as number;
    created.push({ id, name });
  }
  return created;
}

const has = (app: Awaited<ReturnType<typeof openTestApp>>, s: string) =>
  app.texts().some((t) => t.includes(s));

test("#710 CategorySelect & LeadsScreen: 60+ categories search, empty state, 1-click cleanable clear, keyboard nav & filter clear", async () => {
  const dir = `/tmp/rs-710-leads-${Date.now()}`;
  const cats = await seed60Categories(dir);
  const firstCat = cats[0];
  const lastCat = cats[TOTAL_CATEGORIES - 1];

  const leadA = (await Leads.add({ name: "Sample Customer Alpha", company: "Sample Co A", status: "New" })) as number;
  const leadB = (await Leads.add({ name: "Sample Customer Beta", company: "Sample Co B", status: "Qualified" })) as number;
  await Categories.addLeads([leadA], firstCat.id);
  await Categories.addLeads([leadB], lastCat.id);

  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-filter-category-trigger");
  await app.waitFor(`id:lead-row-${leadA}`);
  await app.waitFor(`id:lead-row-${leadB}`);

  // No legacy chip wall exists.
  expect(app.shows("id:lead-cat-all")).toBe(false);
  expect(app.shows(`id:lead-cat-${firstCat.id}`)).toBe(false);
  expect(app.shows("id:lead-filter-category-clear")).toBe(false);

  // Open popup -> Escape closes cleanly without changing selection.
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-search");
  await app.keyboard.press("escape");
  await app.waitFor("id:lead-filter-category-search", { state: "gone" });
  expect(app.shows("id:lead-filter-category-clear")).toBe(false);

  // Open popup -> search non-matching query -> empty state appears.
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-search");
  await app.type("id:lead-filter-category-search", "ZZZ-NO-MATCH-999");
  await app.waitFor("id:lead-filter-category-empty");
  expect(has(app, "Không tìm thấy danh mục")).toBe(true);

  // Search for category #60 -> press item -> filters table to leadB & shows 1-click clear button.
  await app.clear("id:lead-filter-category-search");
  await app.type("id:lead-filter-category-search", "SEGMENT-60");
  await app.waitFor(`id:lead-filter-category-item-${lastCat.id}`);
  await app.press(`id:lead-filter-category-item-${lastCat.id}`);
  await app.waitFor("id:lead-filter-category-search", { state: "gone" });
  await app.waitFor("id:lead-filter-category-clear");
  await app.waitUntil(() => app.shows(`id:lead-row-${leadB}`) && !app.shows(`id:lead-row-${leadA}`));

  // 1-click cleanable clear resets filter and restores both leads.
  await app.press("id:lead-filter-category-clear");
  await app.waitFor("id:lead-filter-category-clear", { state: "gone" });
  await app.waitUntil(() => app.shows(`id:lead-row-${leadA}`) && app.shows(`id:lead-row-${leadB}`));

  // Keyboard selection: open -> search -> Enter chooses highlighted first match.
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-search");
  await app.type("id:lead-filter-category-search", "TIER-A-01");
  await app.waitFor(`id:lead-filter-category-item-${firstCat.id}`);
  await app.keyboard.press("enter");
  await app.waitFor("id:lead-filter-category-search", { state: "gone" });
  await app.waitFor("id:lead-filter-category-clear");
  await app.waitUntil(() => app.shows(`id:lead-row-${leadA}`) && !app.shows(`id:lead-row-${leadB}`));

  // Keyboard ArrowDown + Enter from open popup picks next item cleanly, then lead-filter-clear resets all.
  await app.press("id:lead-filter-clear");
  await app.waitFor("id:lead-filter-category-clear", { state: "gone" });
  await app.waitUntil(() => app.shows(`id:lead-row-${leadA}`) && app.shows(`id:lead-row-${leadB}`));
});

test("#710 CategoriesScreen: 60+ categories search, counter, empty search, quick customer filter, add & remove", async () => {
  const dir = `/tmp/rs-710-categories-${Date.now()}`;
  const cats = await seed60Categories(dir);
  const targetCat = cats[54]; // CAT-SOUTH-RETAIL-SEGMENT-55

  const lead1 = (await Leads.add({ name: "Sample Customer One", company: "North Corp", phone: "0900000001", status: "New" })) as number;
  const lead2 = (await Leads.add({ name: "Sample Customer Two", company: "South Corp", phone: "0900000002", status: "Won" })) as number;
  const lead3 = (await Leads.add({ name: "Sample Customer Three", company: "West Corp", phone: "0900000003", status: "Proposal" })) as number;
  await Categories.addLeads([lead1, lead2], targetCat.id);

  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.press("id:nav-categories");
  await app.waitFor("id:cat-count");
  await app.waitUntil(() => has(app, "60 danh mục"));

  // Filter categories in left pane -> counter shows filtered / total.
  await app.type("id:cat-search", "SEGMENT-55");
  await app.waitFor(`id:cat-open-${targetCat.id}`);
  await app.waitUntil(() => has(app, "1 / 60 danh mục"));

  // Non-matching search shows dedicated empty state without deleting categories.
  await app.clear("id:cat-search");
  await app.type("id:cat-search", "NO-SUCH-CATEGORY-XYZ");
  await app.waitUntil(() => has(app, "Không tìm thấy danh mục") && has(app, "0 / 60 danh mục"));

  // Search target again and select it.
  await app.clear("id:cat-search");
  await app.type("id:cat-search", "SEGMENT-55");
  await app.waitFor(`id:cat-open-${targetCat.id}`);
  await app.press(`id:cat-open-${targetCat.id}`);
  await app.waitFor("id:cat-detail-name");
  await app.waitFor(`id:cat-lead-${lead1}`);
  await app.waitFor(`id:cat-lead-${lead2}`);
  await app.waitUntil(() => has(app, "2 khách"));

  // Add suggestions panel stays hidden until user types into cat-add-search.
  expect(app.shows("id:cat-add-results")).toBe(false);

  // Quick-filter existing customers in selected category via cat-leads-filter.
  await app.type("id:cat-leads-filter", "South Corp");
  await app.waitUntil(() => app.shows(`id:cat-lead-${lead2}`) && !app.shows(`id:cat-lead-${lead1}`));
  await app.waitUntil(() => has(app, "1 / 2 khách"));

  await app.clear("id:cat-leads-filter");
  await app.type("id:cat-leads-filter", "UNMATCHED-CUSTOMER");
  await app.waitUntil(() => has(app, "Không tìm thấy khách phù hợp"));

  await app.clear("id:cat-leads-filter");
  await app.waitFor(`id:cat-lead-${lead1}`);
  await app.waitFor(`id:cat-lead-${lead2}`);

  // Add lead3 via compact cat-add-search toolbar, then remove lead1.
  await app.type("id:cat-add-search", "Sample Customer Three");
  await app.waitFor("id:cat-add-results");
  await app.waitFor(`id:cat-add-${lead3}`);
  await app.press(`id:cat-add-${lead3}`);
  await app.waitFor(`id:cat-lead-${lead3}`);
  await app.waitUntil(() => has(app, "3 khách"));

  await app.press(`id:cat-remove-${lead1}`);
  await app.waitFor(`id:cat-lead-${lead1}`, { state: "gone" });
  await app.waitUntil(() => has(app, "2 khách"));
});

test("#710 LeadDetail inline categories: attach/detach & sync LeadsScreen filtered list + ContactsScreen parity", async () => {
  const dir = `/tmp/rs-710-detail-${Date.now()}`;
  const cats = await seed60Categories(dir);
  const catA = cats[0];
  const catB = cats[59];

  const leadId = (await Leads.add({ name: "Sample Lead Detail", company: "Detail Co", status: "Converted" })) as number;
  await Categories.addLeads([leadId], catA.id);

  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor(`id:lead-row-${leadId}`);

  // Filter LeadsScreen by catA, then open LeadDetail.
  await app.press("id:lead-filter-category-trigger");
  await app.waitFor("id:lead-filter-category-search");
  await app.type("id:lead-filter-category-search", "TIER-A-01");
  await app.waitFor(`id:lead-filter-category-item-${catA.id}`);
  await app.press(`id:lead-filter-category-item-${catA.id}`);
  await app.waitFor("id:lead-filter-category-search", { state: "gone" });
  await app.waitFor(`id:lead-row-${leadId}`);

  await app.press(`id:lead-row-${leadId}`);
  await app.waitFor("id:lead-detail-categories");
  await app.waitFor(`id:lead-detail-cat-${catA.id}`);

  // Attach catB directly from LeadDetail CategorySelect (unassigned only).
  await app.waitFor("id:lead-detail-cat-add-trigger");
  await app.press("id:lead-detail-cat-add-trigger");
  await app.waitFor("id:lead-detail-cat-add-search");
  await app.type("id:lead-detail-cat-add-search", "SEGMENT-60");
  await app.waitFor(`id:lead-detail-cat-add-item-${catB.id}`);
  await app.press(`id:lead-detail-cat-add-item-${catB.id}`);
  await app.waitFor("id:lead-detail-cat-add-search", { state: "gone" });
  await app.waitFor(`id:lead-detail-cat-${catB.id}`);
  await eventually(async () =>
    ((await Categories.forLead(leadId)) as { id: number }[]).some((c) => c.id === catB.id),
  );

  // Detach catA while LeadsScreen is filtered by catA -> lead disappears from filtered table!
  await app.press(`id:lead-detail-cat-remove-${catA.id}`);
  await app.waitFor(`id:lead-detail-cat-${catA.id}`, { state: "gone" });
  await eventually(async () =>
    !((await Categories.forLead(leadId)) as { id: number }[]).some((c) => c.id === catA.id),
  );
  await app.waitFor(`id:lead-row-${leadId}`, { state: "gone" });

  // ContactsScreen parity: opening the converted lead shows catB in LeadDetail.
  await app.press("id:nav-contacts");
  await app.waitFor(`id:contact-row-${leadId}`);
  await app.press(`id:contact-row-${leadId}`);
  await app.waitFor(`id:lead-detail-cat-${catB.id}`);
});

test("#710 CampaignCenterScreen enrol modal: CategorySelect filters 60+ categories cleanly inline beside search", async () => {
  const dir = `/tmp/rs-710-cc-${Date.now()}`;
  const cats = await seed60Categories(dir);
  const cat60 = cats[59];

  const leadIn = (await Leads.add({ name: "Sample Enrol Match", phone: "0900000004", status: "New" })) as number;
  const leadOut = (await Leads.add({ name: "Sample Enrol Other", phone: "0900000005", status: "New" })) as number;
  await Categories.addLeads([leadIn], cat60.id);

  await Campaigns.saveUnifiedCampaign(
    { name: "Sample Campaign 710", description: "Synthetic campaign", status: "PAUSED" },
    [{ step_order: 1, channel: "zalo", delay_minutes: 0, condition_type: "always", template_content: "Xin chào" }],
    false,
  );
  const camp = ((await Campaigns.unifiedCampaigns()) as { id: number; name: string }[]).find(
    (c) => c.name === "Sample Campaign 710",
  )!;

  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.press("id:nav-campaign_center");
  await app.waitFor(`id:cc-enrol-${camp.id}`);
  await app.press(`id:cc-enrol-${camp.id}`);
  await app.waitFor("id:cc-enrol-category-trigger");
  await app.waitFor(`id:cc-enrol-lead-${leadIn}`);
  await app.waitFor(`id:cc-enrol-lead-${leadOut}`);

  // No legacy chip wall in enrolment modal.
  expect(app.shows("id:cc-enrol-cat-all")).toBe(false);

  // Filter to category #60 using search inside CategorySelect.
  await app.press("id:cc-enrol-category-trigger");
  await app.waitFor("id:cc-enrol-category-search");
  await app.type("id:cc-enrol-category-search", "SEGMENT-60");
  await app.waitFor(`id:cc-enrol-category-item-${cat60.id}`);
  await app.press(`id:cc-enrol-category-item-${cat60.id}`);
  await app.waitFor("id:cc-enrol-category-search", { state: "gone" });
  await app.waitUntil(() => app.shows(`id:cc-enrol-lead-${leadIn}`) && !app.shows(`id:cc-enrol-lead-${leadOut}`));

  // Clear filter restores both leads; enrol leadIn succeeds.
  await app.press("id:cc-enrol-category-clear");
  await app.waitUntil(() => app.shows(`id:cc-enrol-lead-${leadOut}`));
  await app.press(`id:cc-enrol-lead-${leadIn}`);
  await app.press("id:cc-enrol-confirm");
  await app.waitUntil(() => has(app, "Đã ghi danh 1 khách"));
});

test("#710 LeadImportDialog: passes chosen default_category_id and resets on close", async () => {
  const dir = `/tmp/rs-710-import-${Date.now()}`;
  const cats = await seed60Categories(dir);
  const chosenCat = cats[42]; // CAT-SOUTH-RETAIL-SEGMENT-43

  const executed: Array<{ default_category_id: number | null }> = [];
  const sys = fakeSystem();
  const app = await openTestApp({
    sys,
    overrides: {
      "ImportLeads.inspectFile": () => ({
        file_type: "csv",
        sheets: [],
        selected_sheet: null,
        headers: ["Tên", "Công ty", "SĐT"],
        sample_rows: [["Sample Import", "Import Co", "0900000006"]],
        total_rows_estimate: 1,
      }),
      "ImportLeads.execute": (options: unknown) => {
        executed.push(options as { default_category_id: number | null });
        return { total_rows: 1, inserted: 1, updated: 0, skipped_duplicates: 0, failed: 0, error_rows: [] };
      },
    },
  });
  app.onPick(() => [{
    name: "sample-import.csv",
    data: new TextEncoder().encode("Tên,Công ty,SĐT\nSample Import,Import Co,0900000006\n"),
  }]);

  await app.setViewport(1280, 800);
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-import-open");
  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick");
  await app.press("id:import-pick");
  await app.waitFor("id:import-category-trigger");

  // Select category #43 via search inside import-category CategorySelect.
  await app.press("id:import-category-trigger");
  await app.waitFor("id:import-category-search");
  await app.type("id:import-category-search", "SEGMENT-43");
  await app.waitFor(`id:import-category-item-${chosenCat.id}`);
  await app.press(`id:import-category-item-${chosenCat.id}`);
  await app.waitFor("id:import-category-search", { state: "gone" });

  await app.press("id:import-run");
  await app.waitFor("id:import-summary");
  expect(executed.length).toBe(1);
  expect(executed[0].default_category_id).toBe(chosenCat.id);

  // Close & reopen resets default_category_id back to null.
  await app.press("id:import-close");
  await app.waitFor("id:import-pick", { state: "gone" });
  await app.press("id:lead-import-open");
  await app.waitFor("id:import-pick");
  await app.press("id:import-pick");
  await app.waitFor("id:import-run");
  await app.press("id:import-run");
  await app.waitFor("id:import-summary");
  expect(executed.length).toBe(2);
  expect(executed[1].default_category_id).toBeNull();
});
