import { expect, test } from "nsh/test";
import type { CrmWorker } from "./stores/crmWorker";
import { MAX_PAGES, PAGE } from "./stores/pagedWorker";
import { TEMPLATE_KEYS, TEMPLATE_NATIVE_FALLBACK, templateHandlers } from "./stores/templatesWorker";
import { WorkerError } from "./worker/errors";

type Call = { op: string; args: Record<string, unknown> | undefined };

function fake(reply: (op: string, args: Record<string, unknown> | undefined) => unknown) {
  const calls: Call[] = [];
  const worker: CrmWorker = {
    call: async (op, args) => {
      calls.push({ op, args });
      return reply(op, args);
    },
  };
  return { worker, calls };
}

/** `n` rows `{id: 1..n}`, served in `limit`/`offset` pages like the worker ops. */
function pager(n: number) {
  return (_op: string, args: Record<string, unknown> | undefined) => {
    const limit = typeof args?.limit === "number" && args.limit > 0 ? args.limit : n;
    const offset = typeof args?.offset === "number" ? args.offset : 0;
    const out: { id: number }[] = [];
    for (let i = offset; i < Math.min(n, offset + limit); i += 1) out.push({ id: i + 1 });
    return out;
  };
}

const rows = (v: unknown) => (Array.isArray(v) ? v.length : -1);

test("the slice answers 15 Templates commands; testSmtpConnection and template stay native", () => {
  const h = templateHandlers(fake(() => true).worker);
  expect([...TEMPLATE_KEYS].sort()).toEqual(Object.keys(h).sort());
  expect(TEMPLATE_KEYS).toHaveLength(15);
  for (const key of TEMPLATE_NATIVE_FALLBACK) expect(TEMPLATE_KEYS).not.toContain(key);
});

test("the four lists are read in pages of 40 and joined, never as one unbounded call", async () => {
  expect(PAGE).toBe(40);
  for (const [key, op] of [
    ["Templates.list", "templates.list"],
    ["Templates.folders", "templates.folders"],
    ["Templates.emailTemplates", "templates.emailTemplates"],
    ["Templates.smtpAccounts", "templates.smtpAccounts"],
  ] as const) {
    const { worker, calls } = fake(pager(90));
    const got = await templateHandlers(worker)[key]?.([null]);
    expect(rows(got)).toBe(90);
    expect(calls.map((c) => [c.op, c.args])).toEqual([
      [op, { limit: 40, offset: 0 }],
      [op, { limit: 40, offset: 40 }],
      [op, { limit: 40, offset: 80 }],
    ]);
  }
});

test("list sends only the filter members that are set, flat next to limit and offset", async () => {
  const { worker, calls } = fake(pager(3));
  const h = templateHandlers(worker);
  await h["Templates.list"]?.([{ channel: "zalo", folder_id: 4, unfiled: false, stage: null, search_query: "chào", tag: undefined, junk: 1 }]);
  await h["Templates.list"]?.([null]);
  await h["Templates.list"]?.([]);
  expect(calls.map((c) => c.args)).toEqual([
    { channel: "zalo", folder_id: 4, unfiled: false, search_query: "chào", limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
    { limit: 40, offset: 0 },
  ]);
});

test("a page answered with -102 is halved and read again; a single row that is still too large fails", async () => {
  const serve = pager(100);
  const { worker, calls } = fake((op, args) => {
    if ((args?.limit as number) > 10) throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
    return serve(op, args);
  });
  const got = await templateHandlers(worker)["Templates.emailTemplates"]?.([]);
  expect(rows(got)).toBe(100);
  expect(calls.some((c) => c.args?.limit === 40) && calls.some((c) => c.args?.limit === 10)).toBe(true);

  const big = fake(() => {
    throw new WorkerError(-102, "reply larger than 1000000 bytes", true);
  });
  let code: unknown = null;
  try {
    await templateHandlers(big.worker)["Templates.list"]?.([null]);
  } catch (e) {
    code = e instanceof WorkerError ? e.code : String(e);
  }
  expect(code).toBe(-102);
  expect(big.calls.map((c) => c.args?.limit)).toEqual([40, 20, 10, 5, 3, 2, 1]);
});

test("a list that never ends throws at the page cap instead of coming back truncated", async () => {
  const { worker, calls } = fake(() => Array.from({ length: PAGE }, (_, i) => ({ id: i })));
  let message = "";
  try {
    await templateHandlers(worker)["Templates.folders"]?.([]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(calls).toHaveLength(MAX_PAGES);
  expect(message).toContain("more than");
});

test("template writers send snake_case members, drop null and unknown ones, and answer like v3: id for creates, null otherwise", async () => {
  const { worker, calls } = fake((op) => (op.startsWith("templates.create") || op === "templates.saveSmtpServer" ? 12 : true));
  const h = templateHandlers(worker);
  const input = { folder_id: null, name: "Chào", channel: "zalo", stage: "new", subject: null, content: "Xin chào", media_url: null, ai_prompt: "p", tags_json: "[]", junk: 1 };
  expect(await h["Templates.createTemplate"]?.([input])).toBe(12);
  expect(await h["Templates.updateTemplate"]?.([{ id: 9, ...input, folder_id: 2 }])).toBeNull();
  expect(await h["Templates.deleteTemplate"]?.([9])).toBeNull();
  expect(await h["Templates.incrementUsage"]?.([9])).toBeNull();
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["templates.createTemplate", { name: "Chào", channel: "zalo", stage: "new", content: "Xin chào", ai_prompt: "p", tags_json: "[]" }],
    ["templates.updateTemplate", { id: 9, folder_id: 2, name: "Chào", channel: "zalo", stage: "new", content: "Xin chào", ai_prompt: "p", tags_json: "[]" }],
    ["templates.deleteTemplate", { id: 9 }],
    ["templates.incrementUsage", { id: 9 }],
  ]);
});

test("folders and email templates keep their positional arguments", async () => {
  const { worker, calls } = fake((op) => (op.startsWith("templates.create") ? 5 : true));
  const h = templateHandlers(worker);
  expect(await h["Templates.createFolder"]?.(["VIP", null])).toBe(5);
  expect(await h["Templates.createFolder"]?.(["Sale", "#ff0000"])).toBe(5);
  expect(await h["Templates.deleteFolder"]?.([5])).toBeNull();
  expect(await h["Templates.createEmailTemplate"]?.(["n", "s", "c"])).toBe(5);
  expect(await h["Templates.updateEmailTemplate"]?.([5, "n2", "s2", "c2"])).toBeNull();
  expect(await h["Templates.deleteEmailTemplate"]?.([5])).toBeNull();
  expect(calls.map((c) => [c.op, c.args])).toEqual([
    ["templates.createFolder", { name: "VIP" }],
    ["templates.createFolder", { name: "Sale", color: "#ff0000" }],
    ["templates.deleteFolder", { id: 5 }],
    ["templates.createEmailTemplate", { name: "n", subject: "s", content: "c" }],
    ["templates.updateEmailTemplate", { id: 5, name: "n2", subject: "s2", content: "c2" }],
    ["templates.deleteEmailTemplate", { id: 5 }],
  ]);
});

test("saveSmtpServer sends the server's members (a blank password included, so the worker keeps the stored one) and answers the id", async () => {
  const { worker, calls } = fake(() => 3);
  const h = templateHandlers(worker);
  const server = { id: 3, name: "Gmail", host: "smtp.gmail.com", port: 587, username: "u", password: "", from_email: "a@b.vn", from_name: "A", security: "tls", created_at: "", extra: 1 };
  expect(await h["Templates.saveSmtpServer"]?.([server])).toBe(3);
  expect(await h["Templates.saveSmtpServer"]?.([{ name: "n", host: "h", port: 25, from_email: "x@y.z", id: null }])).toBe(3);
  expect(await h["Templates.deleteSmtpServer"]?.([3])).toBeNull();
  expect(calls.map((c) => c.args)).toEqual([
    { id: 3, name: "Gmail", host: "smtp.gmail.com", port: 587, username: "u", password: "", from_email: "a@b.vn", from_name: "A", security: "tls", created_at: "" },
    { name: "n", host: "h", port: 25, from_email: "x@y.z" },
    { id: 3 },
  ]);
});

test("worker errors reach the caller with their v3 text and are not retried", async () => {
  const { worker, calls } = fake(() => {
    throw new WorkerError("APP_ERROR", "SMTP server 9 not found", true);
  });
  let message = "";
  try {
    await templateHandlers(worker)["Templates.deleteSmtpServer"]?.([9]);
  } catch (e) {
    message = e instanceof Error ? e.message : String(e);
  }
  expect(message).toBe("SMTP server 9 not found");
  expect(calls).toHaveLength(1);
});
