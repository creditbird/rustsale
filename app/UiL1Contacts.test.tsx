// Headless: the Contacts screen (converted leads) against the real native module.
// Covers listing, search, shared LeadDetail parity (deals, edit/save, 1-click row edit, status leave).
import { expect, test } from "nsh/test";
import { eventually } from "./testing";
import { Deals, Leads } from "./stores/coreBridge";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v3-ui-l1-contacts-${Date.now()}`;

interface LeadRow {
  id: number;
  name: string;
  company: string | null;
  value: number | null;
  about: string | null;
  address: string | null;
  status: string;
}

async function openContacts() {
  await startTestCore(dir);
  const app = await openTestApp();
  await app.setViewport(1280, 800);
  await app.press("id:nav-contacts");
  await app.waitFor("id:contact-search");
  return app;
}
const has = (app: Awaited<ReturnType<typeof openContacts>>, s: string) => app.texts().some((t) => t.includes(s));

test("only converted leads are listed, and the search filters them", async () => {
  const stamp = Date.now();
  const contactName = `Liên hệ ${stamp}`;
  const leadName = `Khách thường ${stamp}`;
  await startTestCore(dir);
  const before = ((await Leads.page({ status: "Converted" }, null, 200)) as { total: number }).total;
  await Leads.add({ name: contactName, status: "Converted" });
  await Leads.add({ name: leadName, status: "New" });
  const app = await openContacts();
  await app.waitUntil(() => has(app, contactName));
  expect(has(app, leadName)).toBe(false);
  const total = before + 1;
  await app.waitUntil(() => has(app, `${total} / ${total} liên hệ`));
  await app.type("id:contact-search", contactName);
  await app.waitUntil(() => has(app, "1 / 1 liên hệ"));
  await app.clear("id:contact-search");
  await app.type("id:contact-search", leadName);
  await app.waitUntil(() => has(app, "Không có liên hệ phù hợp"));
});

test("opening a contact shows the shared detail panel with deals and edit button", async () => {
  const stamp = Date.now();
  const name = `Liên hệ chi tiết ${stamp}`;
  await startTestCore(dir);
  const id = (await Leads.add({
    name,
    status: "Converted",
    company: "Công ty Test",
    email: "lienhe@example.com",
    phone: "0901234567",
  })) as number;
  const deal = (await Deals.create({
    leadId: id,
    title: `Hợp đồng danh bạ ${stamp}`,
    value: 25_000_000,
    stage: "Won",
  })) as { id: number };
  const app = await openContacts();
  await app.type("id:contact-search", name);
  await app.waitFor(`id:contact-row-${id}`);
  await app.press(`id:contact-row-${id}`);
  await app.waitFor("id:lead-detail");
  await app.waitUntil(() => has(app, "lienhe@example.com"));
  expect(has(app, name)).toBe(true);
  expect(app.shows("id:lead-edit")).toBe(true);
  await app.waitFor(`id:lead-deal-${deal.id}`);
  expect(has(app, `Hợp đồng danh bạ ${stamp}`)).toBe(true);
});

test("a contact is edited via detail panel and saved through the core", async () => {
  const stamp = Date.now();
  const original = `Liên hệ sửa ${stamp}`;
  await startTestCore(dir);
  const id = (await Leads.add({
    name: original,
    company: "Công ty Cũ",
    value: 5_000_000,
    status: "Converted",
  })) as number;
  const app = await openContacts();
  await app.type("id:contact-search", original);
  await app.waitFor(`id:contact-row-${id}`);
  await app.press(`id:contact-row-${id}`);
  await app.waitFor("id:lead-edit");
  await app.press("id:lead-edit");
  await app.waitFor("id:lead-edit-name");
  await app.type("id:lead-edit-name", " đã cập nhật");
  await app.type("id:lead-edit-about", "Ghi chú danh bạ mới");
  await app.type("id:lead-edit-address", "123 Lê Lợi, Q1");
  await app.press("id:lead-edit-save");
  await eventually(async () => {
    const fresh = (await Leads.details(id)) as LeadRow;
    return fresh.name === `${original} đã cập nhật`
      && fresh.about === "Ghi chú danh bạ mới"
      && fresh.address === "123 Lê Lợi, Q1";
  });
  await app.waitUntil(() => has(app, `${original} đã cập nhật`));
});

test("clicking the row pencil IconButton opens Contacts directly in edit mode", async () => {
  const stamp = Date.now();
  const original = `Liên hệ nhanh ${stamp}`;
  await startTestCore(dir);
  const id = (await Leads.add({
    name: original,
    company: "Beta Co",
    value: 1_000_000,
    status: "Converted",
  })) as number;
  const app = await openContacts();
  await app.type("id:contact-search", original);
  await app.waitFor(`id:contact-edit-${id}`);
  await app.press(`id:contact-edit-${id}`);
  await app.waitFor("id:lead-edit-name");
  await app.type("id:lead-edit-name", " 1-click");
  await app.press("id:lead-edit-save");
  await eventually(async () => ((await Leads.details(id)) as LeadRow).name === `${original} 1-click`);
  await app.waitUntil(() => has(app, `${original} 1-click`));
});

test("Contacts rejects invalid value client-side and closes panel when status leaves Converted", async () => {
  const stamp = Date.now();
  const original = `Liên hệ trạng thái ${stamp}`;
  await startTestCore(dir);
  const id = (await Leads.add({
    name: original,
    value: 9000,
    status: "Converted",
  })) as number;
  const app = await openContacts();
  await app.type("id:contact-search", original);
  await app.waitFor(`id:contact-edit-${id}`);
  await app.press(`id:contact-edit-${id}`);
  await app.waitFor("id:lead-edit-value");
  await app.clear("id:lead-edit-value");
  await app.type("id:lead-edit-value", "not-a-number");
  await app.press("id:lead-edit-save");
  await app.waitFor("id:lead-edit-error");
  expect(has(app, "Giá trị phải là số không âm.")).toBe(true);
  expect(((await Leads.details(id)) as LeadRow).value).toBe(9000);

  await app.press("id:lead-edit-cancel");
  await app.waitFor("id:set-status-Won");
  await app.press("id:set-status-Won");
  await app.waitFor("id:lead-detail", { state: "gone" });
  await app.waitFor(`id:contact-row-${id}`, { state: "gone" });
});

test("a long name does not push the close IconButton out of the detail panel", async () => {
  const name = `Phòng Khám Vật Lý Trị Liệu Tân Phú Therapy ${Date.now()} Chi Nhánh Số Một`;
  await startTestCore(dir);
  const id = (await Leads.add({ name, status: "Converted" })) as number;
  const app = await openContacts();
  await app.type("id:contact-search", name);
  await app.waitFor(`id:contact-row-${id}`);
  await app.press(`id:contact-row-${id}`);
  await app.waitFor("id:lead-detail");
  expect(app.shows("id:lead-close")).toBe(true);
  expect(app.shows("id:lead-edit")).toBe(true);
  expect(app.accessibility("id:lead-close")?.name).toBe("Đóng");
  expect(app.accessibility("id:lead-edit")?.name).toBe("Chỉnh sửa thông tin");
});
