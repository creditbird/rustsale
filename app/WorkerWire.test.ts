import { expect, test } from "nsh/test";
import { backendFor, resetRoute, routed, viaPort } from "./stores/coreRoute";
import { crmHandlers } from "./stores/crmWorker";
import { SCRAPER_NATIVE_FALLBACK } from "./stores/scraperWorker";
import { TEMPLATE_NATIVE_FALLBACK } from "./stores/templatesWorker";
import {
  BATCH_KEYS,
  CONV_ACCOUNT_KEYS,
  CONV_INBOX_KEYS,
  CONV_LINK_KEYS,
  CONV_PIN_KEYS,
  QUICK_KEYS,
  SCRAPER_CATALOG_KEYS,
  SCRAPER_JOB_KEYS,
  SCRAPER_KEYS,
  TEMPLATE_KEYS,
  CRM_KEYS,
  CoreError,
  LEADS_KEYS,
  SUMMARY_KEYS,
  asCoreError,
  connectWorker,
  dbWorker,
  disconnectWorker,
  enableWorker,
} from "./stores/workerWire";
import { WorkerError } from "./worker/errors";
import type { WorkerCore } from "./worker/core";

type Call = { op: string; args: Record<string, unknown> | undefined };

/** A started worker core whose pool records calls and answers from `reply`. */
function fakeCore(reply: (op: string, args: Record<string, unknown> | undefined) => unknown = () => true) {
  const calls: Call[] = [];
  const core = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        calls.push({ op, args });
        return reply(op, args);
      },
    },
    db: { h: 7, path: "rustsale.db" },
  } as unknown as WorkerCore;
  return { core, calls };
}

/** The conversation/template/scraper groups in the order `connectWorker` wires them (W2: accounts, inbox, pins, links; W3: quick templates; W4: templates; W7: scraper jobs & catalog). */
const W2_ALL = [
  ...CONV_ACCOUNT_KEYS,
  ...CONV_INBOX_KEYS,
  ...CONV_PIN_KEYS,
  ...CONV_LINK_KEYS,
  ...QUICK_KEYS,
  ...TEMPLATE_KEYS,
  ...SCRAPER_JOB_KEYS,
  ...SCRAPER_CATALOG_KEYS,
];

async function fresh() {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  enableWorker(true);
}

const legacy = (log: string[]) => ({
  page: async () => { log.push("legacy.page"); return { items: [] }; },
  update: async () => { log.push("legacy.update"); return true; },
});

test("nothing starts until the app enables the worker", async () => {
  await fresh();
  enableWorker(false);
  let starts = 0;
  const wired = await connectWorker({ start: async () => { starts += 1; return fakeCore().core; } });
  expect(starts).toBe(0);
  expect(wired.keys).toEqual([]);
  expect(backendFor("Leads.page")).toBe("legacy");
});

test("a worker that has every op takes the leads and CRM commands, with the open db handle on each call", async () => {
  await fresh();
  const { core, calls } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  expect(wired.keys).toEqual([...LEADS_KEYS, ...CRM_KEYS, ...BATCH_KEYS, ...SUMMARY_KEYS, ...W2_ALL]);
  for (const key of wired.keys) expect(backendFor(key)).toBe("rul");
  const log: string[] = [];
  const Leads = routed("Leads", () => legacy(log) as never) as unknown as { page(q: unknown, c: unknown, l: unknown): Promise<unknown> };
  await Leads.page({ search: "an" }, undefined, 25);
  const page = calls[calls.length - 1];
  expect(page?.op).toBe("leads.page");
  expect(page?.args).toEqual({ h: 7, query: { search: "an" }, limit: 25 });
  expect(log).toEqual([]);
});

test("a worker without the #216 batch ops keeps Leads.byIds and Deals.page on the legacy path", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "deals.page") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(wired.keys).toEqual([...LEADS_KEYS, ...CRM_KEYS, ...SUMMARY_KEYS, ...W2_ALL]);
  expect(wired.notes.join(" ")).toContain("Deals.page");
  expect(viaPort("Deals.page", [null, null, 50])).toBeNull();
  expect(viaPort("Categories.listPage", [undefined, 50])).not.toBeNull();
});

test("a worker without dashboard.summary keeps only that command on the legacy path (the pages stay on the worker)", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "dashboard.summary") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(wired.keys).toEqual([...LEADS_KEYS, ...CRM_KEYS, ...BATCH_KEYS, ...W2_ALL]);
  expect(wired.notes.join(" ")).toContain("Dashboard.summary");
  expect(viaPort("Dashboard.summary", [])).toBeNull();
  expect(viaPort("Deals.page", [null, null, 50])).not.toBeNull();
});

test("viaPort answers a page from the worker, and says null when no worker is wired", async () => {
  await fresh();
  expect(viaPort("Categories.listPage", [undefined, 50])).toBeNull();
  const { core, calls } = fakeCore((op) => (op === "categories.list" ? [{ id: 1, name: "a" }] : true));
  await connectWorker({ start: async () => core });
  const page = await viaPort("Categories.listPage", [undefined, 50]);
  expect(page).toEqual({ items: [{ id: 1, name: "a" }], nextCursor: null });
  expect(calls[calls.length - 1]).toEqual({ op: "categories.list", args: { limit: 50, h: 7 } });
  await disconnectWorker({ stop: async () => undefined });
  expect(viaPort("Categories.listPage", [undefined, 50])).toBeNull();
});

test("a worker without the #207 ops takes only the leads commands; the CRM commands stay native", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "categories.list") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(wired.keys).toEqual([...LEADS_KEYS, ...W2_ALL]);
  expect(wired.notes.join(" ")).toContain("unsupported op");
  expect(backendFor("Leads.page")).toBe("rul");
  expect(backendFor("LeadsMore.update")).toBe("legacy");
  const log: string[] = [];
  const LeadsMore = routed("LeadsMore", () => legacy(log) as never) as unknown as { update(l: unknown): Promise<unknown> };
  await LeadsMore.update({ id: 1 });
  expect(log).toEqual(["legacy.update"]);
});

test("a worker that does not start, or cannot read the leads table, changes nothing", async () => {
  await fresh();
  const failed = await connectWorker({ start: async () => { throw new WorkerError("SPAWN_FAILED", "no such command", false); } });
  expect(failed.keys).toEqual([]);
  expect(failed.notes.join(" ")).toContain("did not start");
  expect(backendFor("Leads.page")).toBe("legacy");

  await fresh();
  let stopped = 0;
  const { core } = fakeCore((op) => {
    if (op === "leads.owners") throw new WorkerError("APP_ERROR", "no such table: leads", true);
    return true;
  });
  const bad = await connectWorker({ start: async () => core, stop: async () => { stopped += 1; } });
  expect(bad.keys).toEqual([]);
  expect(stopped).toBe(1);
  expect(backendFor("Leads.page")).toBe("legacy");
});

test("the worker starts once, however many screens call startCore", async () => {
  await fresh();
  let starts = 0;
  const start = async () => { starts += 1; return fakeCore().core; };
  const [a, b] = await Promise.all([connectWorker({ start }), connectWorker({ start })]);
  expect(starts).toBe(1);
  expect(a).toBe(b);
});

test("disconnecting sends every command back to the native core", async () => {
  await fresh();
  await connectWorker({ start: async () => fakeCore().core });
  expect(backendFor("Leads.page")).toBe("rul");
  await disconnectWorker({ stop: async () => undefined });
  expect(backendFor("Leads.page")).toBe("legacy");
});

test("worker failures reach the screens with the native codes", () => {
  const code = (e: unknown) => (asCoreError(e) as CoreError).code;
  expect(code(new WorkerError("APP_ERROR", "lead 9 not found", true))).toBe("not_found");
  expect(code(new WorkerError("APP_ERROR", "name is required", true))).toBe("invalid_request");
  expect(code(new WorkerError(-100, "invalid request", true))).toBe("invalid_request");
  expect(code(new WorkerError("TIMEOUT", "no reply in 30000 ms", true))).toBe("unavailable");
  expect(code(new WorkerError("WORKER_DEAD", "gave up", false))).toBe("unavailable");
  expect(code(new WorkerError(-105, "database error while writing the result", true))).toBe("internal");
  const other = new Error("boom");
  expect(asCoreError(other)).toBe(other);
});

test("a wired command that fails throws a CoreError with a native code the screens already show", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "leads.updateStatus") throw new WorkerError("TIMEOUT", "no reply in 30000 ms", true);
    return true;
  });
  await connectWorker({ start: async () => core });
  const Leads = routed("Leads", () => legacy([]) as never) as unknown as { updateStatus(id: number, s: string): Promise<unknown> };
  let thrown: unknown = null;
  try { await Leads.updateStatus(3, "Won"); } catch (e) { thrown = e; }
  expect(thrown instanceof CoreError).toBe(true);
  expect((thrown as CoreError).code).toBe("unavailable");
});

test("every wired key has a CRM handler and none is an all-rows list", () => {
  const all = [...LEADS_KEYS, ...CRM_KEYS, ...BATCH_KEYS, ...SUMMARY_KEYS];
  const handlers = crmHandlers(dbWorker({ call: async () => true }, 1));
  for (const key of all) expect(handlers[key]).toBeDefined();
  for (const gone of ["LeadsMore.list", "LeadsMore.activities", "Deals.list", "Categories.list", "Categories.leads", "Leads.categories"]) {
    expect(all).not.toContain(gone);
  }
  // outreachPage (and outreachIds) belong to the Outreach screens, outside W1: they stay on the native core.
  expect(all).not.toContain("LeadsMore.outreachPage");
  expect(all).not.toContain("LeadsMore.outreachIdsPage");
  expect(new Set(all).size).toBe(all.length);
});

test("dbWorker adds the handle without changing the other arguments", async () => {
  const { core, calls } = fakeCore();
  await dbWorker(core.pool, 7).call("deals.create", { title: "x" });
  await dbWorker(core.pool, 7).call("leads.owners");
  expect(calls).toEqual([
    { op: "deals.create", args: { title: "x", h: 7 } },
    { op: "leads.owners", args: { h: 7 } },
  ]);
});

// ---- W2 (#173): conversation links, pins, direct-chat accounts ----

test("the W2 groups are probed one by one: a binary without the pin op keeps only the pins on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "conversationActions.pinnedMessages") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(wired.keys).toEqual([
    ...LEADS_KEYS,
    ...CRM_KEYS,
    ...BATCH_KEYS,
    ...SUMMARY_KEYS,
    ...CONV_ACCOUNT_KEYS,
    ...CONV_INBOX_KEYS,
    ...CONV_LINK_KEYS,
    ...QUICK_KEYS,
    ...TEMPLATE_KEYS,
    ...SCRAPER_JOB_KEYS,
    ...SCRAPER_CATALOG_KEYS,
  ]);
  expect(wired.notes.join(" ")).toContain("Message pins left on the native core");
  expect(backendFor("ConversationActions.pinnedMessages")).toBe("legacy");
  expect(backendFor("ConversationActions.linkIdentity")).toBe("rul");
  expect(backendFor("Conversations.directChatAccounts")).toBe("rul");
  expect(calls.some((c) => c.op === "conversationActions.pinnedMessages" && c.args?.conversationId === 0)).toBe(true);
});

test("a link writer that answers 'identity 0 not found' proves the op is there; -104 sends the links back to the native core", async () => {
  await fresh();
  const has = fakeCore((op) => {
    if (op === "conversationActions.linkIdentity") throw new WorkerError("APP_ERROR", "identity 0 not found", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => has.core });
  for (const key of CONV_LINK_KEYS) expect(wired.keys).toContain(key);

  await fresh();
  const lacks = fakeCore((op) => {
    if (op === "conversationActions.linkIdentity") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired2 = await connectWorker({ start: async () => lacks.core });
  for (const key of CONV_LINK_KEYS) expect(wired2.keys).not.toContain(key);
  expect(wired2.notes.join(" ")).toContain("Conversation links left on the native core");
  expect(backendFor("ConversationActions.relinkLead")).toBe("legacy");
});

test("only the expected 'identity 0 not found' proves the link op is there; any other error keeps the links on the native core", async () => {
  for (const message of ["database is locked", "no such table: channel_identities", "lead 0 not found", "identity 5 not found"]) {
    await fresh();
    const core = fakeCore((op) => {
      if (op === "conversationActions.linkIdentity") throw new WorkerError("APP_ERROR", message, true);
      return true;
    });
    const wired = await connectWorker({ start: async () => core.core });
    for (const key of CONV_LINK_KEYS) expect(wired.keys).not.toContain(key);
    expect(wired.notes.join(" ")).toContain(`Conversation links left on the native core: conversationActions.linkIdentity: APP_ERROR ${message}`);
    expect(backendFor("ConversationActions.linkIdentity")).toBe("legacy");
    // The other groups are probed on their own and stay on the worker.
    for (const key of [...CONV_ACCOUNT_KEYS, ...CONV_PIN_KEYS]) expect(wired.keys).toContain(key);
  }
});

test("the quick-template group has its own probe: a binary without the ops keeps only those five on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "conversationActions.quickTemplates") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  for (const key of QUICK_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of [...CONV_ACCOUNT_KEYS, ...CONV_PIN_KEYS, ...CONV_LINK_KEYS]) expect(wired.keys).toContain(key);
  expect(wired.notes.join(" ")).toContain("Quick templates left on the native core");
  // The probe is the list read with one row: it changes nothing.
  const probe = calls.find((c) => c.op === "conversationActions.quickTemplates");
  expect(probe?.args).toEqual({ h: 7, limit: 1 });
});

test("a quick-template probe that fails with anything but -104 (a locked database) is not 'the op exists' either", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "conversationActions.quickTemplates") throw new WorkerError("APP_ERROR", "database is locked", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  for (const key of QUICK_KEYS) expect(wired.keys).not.toContain(key);
  expect(wired.notes.join(" ")).toContain("database is locked");
});

test("the templates group has its own probe: a binary without templates.* keeps only those 15 on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "templates.folders") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(TEMPLATE_KEYS).toHaveLength(15);
  for (const key of TEMPLATE_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of [...CONV_ACCOUNT_KEYS, ...CONV_PIN_KEYS, ...CONV_LINK_KEYS, ...QUICK_KEYS]) expect(wired.keys).toContain(key);
  expect(wired.notes.join(" ")).toContain("Templates left on the native core");
  // The probe reads one row: it changes nothing.
  expect(calls.find((c) => c.op === "templates.folders")?.args).toEqual({ h: 7, limit: 1 });
});

test("with the ops present the templates commands go to the worker, and testSmtpConnection / template stay native", async () => {
  await fresh();
  const { core } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  for (const key of TEMPLATE_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.keys).toContain("Templates.smtpAccounts");
  for (const key of TEMPLATE_NATIVE_FALLBACK) expect(backendFor(key)).toBe("legacy");
});

test("the commands of batch B (no worker op yet) stay on the native core even when the worker has batch A", async () => {
  await fresh();
  const { core } = fakeCore();
  await connectWorker({ start: async () => core });
  for (const key of [
    "Conversations.markRead", "Conversations.timeline",
    "ConversationActions.contactTimeline", "ConversationActions.identityTimeline", "ConversationActions.deleteConversation",
  ]) expect(backendFor(key)).toBe("legacy");
});

// ---- #173 PR 3: the inbox ----

test("the inbox is probed with a one-row read; a binary without the op keeps only the inbox on the native core", async () => {
  await fresh();
  const has = fakeCore();
  await connectWorker({ start: async () => has.core });
  expect(backendFor("Conversations.inboxPage")).toBe("rul");
  expect(has.calls.some((c) => c.op === "conversations.inboxPage" && c.args?.limit === 1)).toBe(true);

  await fresh();
  const lacks = fakeCore((op) => {
    if (op === "conversations.inboxPage") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => lacks.core });
  for (const key of CONV_INBOX_KEYS) expect(wired.keys).not.toContain(key);
  expect(wired.notes.join(" ")).toContain("Inbox left on the native core: conversations.inboxPage: unsupported op");
  expect(backendFor("Conversations.inboxPage")).toBe("legacy");
  expect(backendFor("Conversations.directChatAccounts")).toBe("rul");
});

// ---- W7 (#181): scraper data side (jobs/results + local SQLite administrative catalog) ----

test("the W7 scraper job probe keeps only the 4 job commands native on -104 or schema error", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "googleMaps.listJobs") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(SCRAPER_JOB_KEYS).toHaveLength(4);
  for (const key of SCRAPER_JOB_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of SCRAPER_CATALOG_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.notes.join(" ")).toContain("Scraper jobs left on the native core: googleMaps.listJobs: unsupported op");
  expect(calls.find((c) => c.op === "googleMaps.listJobs")?.args).toEqual({ h: 7, limit: 1 });

  await fresh();
  const missingTable = fakeCore((op) => {
    if (op === "googleMaps.listJobs") throw new WorkerError("APP_ERROR", "no such table: google_maps_scrape_jobs", true);
    return true;
  });
  const wired2 = await connectWorker({ start: async () => missingTable.core });
  for (const key of SCRAPER_JOB_KEYS) expect(wired2.keys).not.toContain(key);
  expect(wired2.notes.join(" ")).toContain("no such table: google_maps_scrape_jobs");
});

test("the W7 scraper catalog probe keeps only the 6 catalog/grid commands native on -104 or schema error", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "googleMapsMore.countryStatus") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(SCRAPER_CATALOG_KEYS).toHaveLength(6);
  for (const key of SCRAPER_CATALOG_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of SCRAPER_JOB_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.notes.join(" ")).toContain("Scraper catalog left on the native core: googleMapsMore.countryStatus: unsupported op");
  expect(calls.find((c) => c.op === "googleMapsMore.countryStatus")?.args).toEqual({ h: 7, country_code: "VN" });

  await fresh();
  const missingTable = fakeCore((op) => {
    if (op === "googleMapsMore.countryStatus") throw new WorkerError("APP_ERROR", "no such table: administrative_catalog_countries", true);
    return true;
  });
  const wired2 = await connectWorker({ start: async () => missingTable.core });
  for (const key of SCRAPER_CATALOG_KEYS) expect(wired2.keys).not.toContain(key);
  expect(wired2.notes.join(" ")).toContain("no such table: administrative_catalog_countries");
});

test("with W7 ops present the 10 scraper data commands route to the worker while the 8 engine commands and 3 HTTP catalog commands stay native", async () => {
  await fresh();
  const { core } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  expect(SCRAPER_KEYS).toHaveLength(10);
  for (const key of SCRAPER_KEYS) {
    expect(wired.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
  expect(SCRAPER_NATIVE_FALLBACK).toHaveLength(11);
  for (const key of SCRAPER_NATIVE_FALLBACK) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
});
