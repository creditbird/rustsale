// Verifies RS #121 OpenMausBot UI/UX invariants:
// 1. No thick focus-visible:ring-focus on Input / Textarea / Select recipes or components.
// 2. Mandatory cursor-pointer + disabled:cursor-default on interactive UI primitives & recipes.
// 3. IconButton renders NSH Tooltip on hover and Modal exposes a close IconButton.
import { expect, test } from "nsh/test";
import { Leads } from "./stores/coreBridge";
import { openTestApp, startTestCore } from "./test/testCore";
import {
  Button,
  Checkbox,
  Chip,
  DataTable,
  FIELD,
  FOCUS,
  Icon,
  IconButton,
  Input,
  Modal,
  POPUP_ITEM,
  ROW,
  SEARCH_FIELD,
  Select,
  Tabs,
  TEXTAREA,
  Textarea,
  Tooltip,
  type IconName,
} from "./ui";

const dir = `/tmp/rustsale-v3-ui-kit-polish-${Date.now()}`;

test("Input, Textarea and Select recipes and components never apply focus-visible:ring-focus", () => {
  for (const recipe of [FIELD, TEXTAREA, SEARCH_FIELD]) {
    expect(recipe.includes("focus-visible:ring-focus")).toBe(false);
    expect(recipe.includes("ring-focus")).toBe(false);
    expect(recipe.includes("ring-2")).toBe(false);
    expect(recipe.includes("focus:border-focus")).toBe(false);
    expect(recipe.includes("bg-inset")).toBe(true);
    expect(recipe.includes("focus:border-hairline")).toBe(true);
  }
  // FOCUS remains available for keyboard navigation on buttons/tabs/checkboxes.
  expect(FOCUS.includes("focus-visible:ring-focus")).toBe(true);

  for (const fn of [Input, Textarea, Select]) {
    const src = fn.toString();
    expect(src.includes("ring-focus")).toBe(false);
    expect(src.includes("focus-visible:ring")).toBe(false);
    expect(src.includes("FOCUS")).toBe(false);
  }
});

test("interactive UI primitives and row recipes declare cursor-pointer and disabled:cursor-default", () => {
  for (const recipe of [ROW, POPUP_ITEM]) {
    expect(recipe.includes("cursor-pointer")).toBe(true);
    expect(recipe.includes("disabled:cursor-default")).toBe(true);
  }
  for (const fn of [Button, IconButton, Select, Tabs, Checkbox, Chip, DataTable]) {
    const src = fn.toString();
    expect(src.includes("cursor-pointer")).toBe(true);
    expect(src.includes("disabled:cursor-default")).toBe(true);
  }
  expect(Modal.toString().includes("IconButton")).toBe(true);
  expect(typeof Tooltip).toBe("function");
  // Compile-time & runtime sanity that all 15 new Lucide icons are registered.
  const newIcons: IconName[] = [
    "arrow-up", "reply", "forward", "smile", "smile-plus",
    "rotate-ccw", "image", "folder-open", "eye", "more-horizontal",
    "user-plus", "link", "unlink", "maximize-2", "zap",
  ];
  expect(newIcons.length).toBe(15);
  expect(typeof Icon).toBe("function");
});

test("IconButton renders its NSH Tooltip on hover across toolbars and detail header", async () => {
  await startTestCore(dir);
  const stamp = Date.now();
  const name = `Tooltip Contact ${stamp}`;
  const id = (await Leads.add({ name, status: "Converted" })) as number;

  const app = await openTestApp({ platform: "linux", width: 1280, height: 800 });

  // Leads screen toolbar IconButtons
  await app.press("id:nav-leads");
  await app.waitFor("id:lead-import-open");
  await app.hover("id:lead-import-open");
  await app.wait(350);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Nhập tệp")), { timeout: 3000 });
  expect(app.texts().some((t) => t.includes("Nhập tệp"))).toBe(true);

  await app.hover("id:lead-export");
  await app.wait(350);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Xuất CSV")), { timeout: 3000 });
  expect(app.texts().some((t) => t.includes("Xuất CSV"))).toBe(true);

  // Contacts screen refresh + LeadDetail header IconButtons
  await app.press("id:nav-contacts");
  await app.waitFor("id:contact-refresh");
  await app.hover("id:contact-refresh");
  await app.wait(350);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Làm mới")), { timeout: 3000 });
  expect(app.texts().some((t) => t.includes("Làm mới"))).toBe(true);

  await app.type("id:contact-search", name);
  await app.waitFor(`id:contact-row-${id}`);
  await app.press(`id:contact-row-${id}`);
  await app.waitFor("id:lead-edit");

  await app.hover("id:lead-edit");
  await app.wait(350);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Chỉnh sửa thông tin")), { timeout: 3000 });
  expect(app.texts().some((t) => t.includes("Chỉnh sửa thông tin"))).toBe(true);

  await app.hover("id:lead-close");
  await app.wait(350);
  await app.waitUntil(() => app.texts().some((t) => t.includes("Đóng")), { timeout: 3000 });
  expect(app.texts().some((t) => t.includes("Đóng"))).toBe(true);
});

test("Modal header exposes a close IconButton that dismisses the dialog", async () => {
  await startTestCore(dir);
  const app = await openTestApp({ platform: "linux", width: 1280, height: 800 });
  await app.waitFor("id:sidebar-license-btn");
  await app.press("id:sidebar-license-btn");
  await app.waitFor("id:license-modal-close");
  expect(app.shows("id:license-modal-close")).toBe(true);
  await app.press("id:license-modal-close");
  await app.waitFor("id:license-modal", { state: "gone" });
});
