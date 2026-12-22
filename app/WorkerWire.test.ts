import { expect, test } from "nsh/test";
import { backendFor, resetRoute, routed, viaPort } from "./stores/coreRoute";
import { crmHandlers } from "./stores/crmWorker";
import { MEDIA_BRIDGE_KEYS } from "./stores/mediaBridge";
import { AI_NATIVE_FALLBACK } from "./stores/aiWorker";
import { FACEBOOK_NATIVE_FALLBACK } from "./stores/facebookWorker";
import { SCRAPER_ENGINE_FALLBACK, SCRAPER_NATIVE_FALLBACK } from "./stores/scraperWorker";
import { SETTINGS_AUTOSTART_KEYS, SETTINGS_NATIVE_FALLBACK, SETTINGS_SHELL_KEYS } from "./stores/settingsWorker";
import { TEMPLATE_NATIVE_FALLBACK } from "./stores/templatesWorker";
import {
  AI_KEYS,
  BATCH_KEYS,
  CAMPAIGN_KEYS,
  CATALOG_DB_PATH,
  CONV_ACCOUNT_KEYS,
  CONV_INBOX_KEYS,
  CONV_LINK_KEYS,
  CONV_LIST_KEYS,
  CONV_PIN_KEYS,
  CONV_TIMELINE_KEYS,
  CONV_WRITE_KEYS,
  QUICK_KEYS,
  SCRAPER_CATALOG_KEYS,
  SCRAPER_JOB_KEYS,
  SCRAPER_KEYS,
  SETTINGS_KEYS,
  SETTINGS_STORAGE_KEYS,
  TEMPLATE_KEYS,
  CRM_KEYS,
  CoreError,
  ENGINE_BRIDGE_KEYS,
  FACEBOOK_KEYS,
  LEADS_KEYS,
  NETWORK_KEYS,
  SUMMARY_KEYS,
  asCoreError,
  connectWorker,
  dbWorker,
  disconnectWorker,
  enableWorker,
} from "./stores/workerWire";
import { CORE_CALL_SITES } from "./test/coreCallSites.generated";
import { WorkerError } from "./worker/errors";
import type { WorkerCore } from "./worker/core";
import type { DbRef } from "./worker/pool";

type Call = { op: string; args: Record<string, unknown> | undefined };

/** A started worker core whose pool records calls, db opens/closes, and answers from `reply`. */
function fakeCore(
  reply: (op: string, args: Record<string, unknown> | undefined) => unknown = () => true,
  opts: { openDb?: (path: string) => Promise<DbRef> | DbRef } = {},
) {
  const calls: Call[] = [];
  const opened: string[] = [];
  const closed: DbRef[] = [];
  let nextH = 11;
  const core = {
    pool: {
      call: async (op: string, args?: Record<string, unknown>) => {
        calls.push({ op, args });
        return reply(op, args);
      },
      openDb: async (path: string) => {
        opened.push(path);
        if (opts.openDb !== undefined) return await opts.openDb(path);
        const h = nextH;
        nextH += 1;
        return { h, path };
      },
      closeDb: async (db: DbRef) => {
        closed.push(db);
      },
    },
    db: { h: 7, path: "rustsale.db" },
  } as unknown as WorkerCore;
  return { core, calls, opened, closed };
}

/** The probed worker groups plus the 39 engine-bridged commands wired on connect. */
const W2_ALL = [
  ...CONV_ACCOUNT_KEYS,
  ...CONV_INBOX_KEYS,
  ...CONV_PIN_KEYS,
  ...CONV_LINK_KEYS,
  ...QUICK_KEYS,
  ...CONV_TIMELINE_KEYS,
  ...CONV_WRITE_KEYS,
  ...CONV_LIST_KEYS,
  ...TEMPLATE_KEYS,
  ...CAMPAIGN_KEYS,
  ...SETTINGS_KEYS,
  ...AI_KEYS,
  ...SETTINGS_SHELL_KEYS,
  ...FACEBOOK_KEYS,
  ...SCRAPER_JOB_KEYS,
  ...NETWORK_KEYS,
  ...SCRAPER_CATALOG_KEYS,
  ...SETTINGS_AUTOSTART_KEYS,
  ...SETTINGS_STORAGE_KEYS,
  ...ENGINE_BRIDGE_KEYS,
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
  expect(code(new WorkerError("APP_ERROR", "account disconnected", true))).toBe("unavailable");
  expect(code(new WorkerError("APP_ERROR", "account already disconnected", true))).toBe("unavailable");
  expect(code(new WorkerError("APP_ERROR", "duplicate phone", true))).toBe("conflict");
  expect(code(new WorkerError("APP_ERROR", "AI proposal 42 is already APPROVED; only a pending proposal can be edited", true))).toBe("conflict");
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
  // B1 (#331): the two outreach pages are wired with the CRM group; the all-rows outreachIds stays out.
  expect(CRM_KEYS).toContain("LeadsMore.outreachPage");
  expect(CRM_KEYS).toContain("LeadsMore.outreachIdsPage");
  expect(all).not.toContain("LeadsMore.outreachIds");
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
    ...CONV_TIMELINE_KEYS,
    ...CONV_WRITE_KEYS,
  ...CONV_LIST_KEYS,
    ...TEMPLATE_KEYS,
    ...CAMPAIGN_KEYS,
    ...SETTINGS_KEYS,
    ...AI_KEYS,
    ...SETTINGS_SHELL_KEYS,
    ...FACEBOOK_KEYS,
    ...SCRAPER_JOB_KEYS,
    ...NETWORK_KEYS,
    ...SCRAPER_CATALOG_KEYS,
    ...SETTINGS_AUTOSTART_KEYS,
    ...SETTINGS_STORAGE_KEYS,
    ...ENGINE_BRIDGE_KEYS,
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

test("with the ops present the templates commands go to the worker, testSmtpConnection goes to the engine, and template stays legacy", async () => {
  await fresh();
  const { core } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  for (const key of TEMPLATE_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.keys).toContain("Templates.smtpAccounts");
  expect(backendFor("Templates.testSmtpConnection")).toBe("rul");
  for (const key of TEMPLATE_NATIVE_FALLBACK) {
    if (ENGINE_BRIDGE_KEYS.includes(key)) expect(backendFor(key)).toBe("rul");
    else expect(backendFor(key)).toBe("legacy");
  }
});

test("the media commands are wired only when the app gives a data folder, and then go to the port", async () => {
  await fresh();
  const without = await connectWorker({ start: async () => fakeCore().core });
  expect(without.keys).not.toContain("ConversationNetwork.pickAndStageAttachments");
  expect(backendFor("ConversationNetwork.pickAndStageAttachments")).toBe("legacy");
  await fresh();
  const wired = await connectWorker({ start: async () => fakeCore().core, dataDir: async () => "/tmp/rs-wire-data" });
  for (const key of MEDIA_BRIDGE_KEYS) {
    expect(wired.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
});

test("the B1 commands (timelines, markRead, deleteConversation) ride the worker, each group probed on its own", async () => {
  await fresh();
  const has = fakeCore();
  await connectWorker({ start: async () => has.core });
  for (const key of [...CONV_TIMELINE_KEYS, ...CONV_WRITE_KEYS]) expect(backendFor(key)).toBe("rul");
  expect(CONV_TIMELINE_KEYS).toHaveLength(3);
  expect(CONV_WRITE_KEYS).toHaveLength(2);
  // The timeline probe is a one-row read of conversation 0; the write probe is a markRead with no id (changed: 0).
  expect(has.calls.some((c) => c.op === "conversations.timeline" && c.args?.conversationId === 0 && c.args?.limit === 1)).toBe(true);
  expect(has.calls.some((c) => c.op === "conversations.markRead" && Object.keys(c.args ?? {}).every((k) => k === "h"))).toBe(true);

  await fresh();
  const noTimeline = fakeCore((op) => {
    if (op === "conversations.timeline") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => noTimeline.core });
  for (const key of CONV_TIMELINE_KEYS) expect(backendFor(key)).toBe("legacy");
  for (const key of CONV_WRITE_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.notes.join(" ")).toContain("Timelines left on the native core");

  await fresh();
  const noWrite = fakeCore((op) => {
    if (op === "conversations.markRead") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired2 = await connectWorker({ start: async () => noWrite.core });
  for (const key of CONV_WRITE_KEYS) expect(backendFor(key)).toBe("legacy");
  for (const key of CONV_TIMELINE_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired2.notes.join(" ")).toContain("Read marks and deletes left on the native core");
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

// ---- #175 slice 2: group members and managed accounts ----

test("the three network reads are probed together; one missing op keeps all three on the native core", async () => {
  await fresh();
  const has = fakeCore();
  const ok = await connectWorker({ start: async () => has.core });
  for (const key of NETWORK_KEYS) {
    expect(ok.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
  expect(has.calls.some((c) => c.op === "conversationNetwork.groupMembers" && c.args?.conversationId === 0)).toBe(true);
  expect(has.calls.some((c) => c.op === "conversationNetwork.whatsappAccounts")).toBe(true);
  expect(has.calls.some((c) => c.op === "zalo.accounts")).toBe(true);
  // The engine-backed Zalo/WhatsApp/outbox commands are routed through EngineClient (never legacy).
  for (const key of ["Zalo.verifySession", "Zalo.startQrLogin", "ConversationNetwork.forwardMessage", "ConversationNetwork.startWhatsappQr"]) {
    expect(backendFor(key)).toBe("rul");
  }

  await fresh();
  const lacks = fakeCore((op) => {
    if (op === "zalo.accounts") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => lacks.core });
  for (const key of NETWORK_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  expect(wired.notes.join(" ")).toContain("Group members and managed accounts left on the native core: zalo.accounts: unsupported op");
  expect(backendFor("Conversations.inboxPage")).toBe("rul");
});

// ---- W5 (#179): Settings and AI approval ----

test("the settings group has its own read-only probe: -104 leaves only those 4 on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "settings.currency") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(SETTINGS_KEYS).toHaveLength(4);
  for (const key of SETTINGS_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of AI_KEYS) expect(wired.keys).toContain(key);
  expect(wired.notes.join(" ")).toContain("Settings left on the native core: settings.currency: unsupported op");
  expect(calls.find((c) => c.op === "settings.currency")?.args).toEqual({ h: 7 });
});

test("the AI approval group has its own read-only probe: -104 leaves only those 4 on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "ai.proposals") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(AI_KEYS).toHaveLength(4);
  for (const key of AI_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of SETTINGS_KEYS) expect(wired.keys).toContain(key);
  expect(wired.notes.join(" ")).toContain("AI approval left on the native core: ai.proposals: unsupported op");
  expect(calls.find((c) => c.op === "ai.proposals")?.args).toEqual({ h: 7, limit: 1 });
});

test("a W5 probe error other than -104 (such as database locked) also keeps that group native", async () => {
  await fresh();
  const { core } = fakeCore((op) => {
    if (op === "settings.currency" || op === "ai.proposals") {
      throw new WorkerError("APP_ERROR", "database is locked", true);
    }
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  for (const key of [...SETTINGS_KEYS, ...AI_KEYS]) expect(wired.keys).not.toContain(key);
  expect(wired.notes.join(" ")).toContain("Settings left on the native core: settings.currency: APP_ERROR database is locked");
  expect(wired.notes.join(" ")).toContain("AI approval left on the native core: ai.proposals: APP_ERROR database is locked");
});

test("with W5 ops present Settings (currency/language, shell) and Ai route to the worker, autostart is always on, and only pendingProposals stays native", async () => {
  await fresh();
  const { core } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  for (const key of [...SETTINGS_KEYS, ...SETTINGS_SHELL_KEYS, ...SETTINGS_AUTOSTART_KEYS, ...AI_KEYS]) {
    expect(wired.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
  for (const key of AI_NATIVE_FALLBACK) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
});

// ---- #178: campaigns ----

test("the campaigns group is probed with a one-row read; a binary without it keeps only the campaigns on the native core", async () => {
  await fresh();
  const has = fakeCore();
  await connectWorker({ start: async () => has.core });
  expect(backendFor("Campaigns.unifiedCampaigns")).toBe("rul");
  expect(has.calls.some((c) => c.op === "campaigns.unifiedCampaigns" && c.args?.limit === 1)).toBe(true);

  await fresh();
  const lacks = fakeCore((op) => {
    if (op === "campaigns.unifiedCampaigns") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => lacks.core });
  for (const key of CAMPAIGN_KEYS) expect(wired.keys).not.toContain(key);
  expect(wired.notes.join(" ")).toContain("Campaigns left on the native core: campaigns.unifiedCampaigns: unsupported op");
  expect(backendFor("Campaigns.saveUnifiedCampaign")).toBe("legacy");
  expect(backendFor("Conversations.inboxPage")).toBe("rul");
});

test("network campaign jobs route through EngineClient and populate rides the Campaigns worker group", async () => {
  await fresh();
  const { core } = fakeCore();
  await connectWorker({ start: async () => core });
  expect(CAMPAIGN_KEYS).toContain("Campaigns.populateWhatsappCampaignRecipients");
  expect(backendFor("Campaigns.populateWhatsappCampaignRecipients")).toBe("rul");
  for (const key of [
    "Campaigns.startWhatsappCampaign",
    "Campaigns.startZaloOutreach",
    "Campaigns.sendEmailOutreach",
  ]) expect(backendFor(key)).toBe("rul");
});

// ---- W6 (#180): Facebook ----

test("the Facebook group has its own probe: a binary without facebook.* keeps only those 12 on the native core", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "facebook.accounts") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(FACEBOOK_KEYS).toHaveLength(12);
  for (const key of FACEBOOK_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of [...CONV_ACCOUNT_KEYS, ...QUICK_KEYS, ...TEMPLATE_KEYS]) expect(wired.keys).toContain(key);
  expect(wired.notes.join(" ")).toContain("Facebook left on the native core");
  // The probe reads one row: it changes nothing.
  expect(calls.find((c) => c.op === "facebook.accounts")?.args).toEqual({ h: 7, limit: 1 });
});

test("with the ops present the Facebook data commands go to the worker, and the network commands stay native", async () => {
  await fresh();
  const { core } = fakeCore();
  const wired = await connectWorker({ start: async () => core });
  for (const key of FACEBOOK_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.keys).toContain("Facebook.pageHealth");
  for (const key of FACEBOOK_NATIVE_FALLBACK) {
    expect(FACEBOOK_KEYS).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
});

// ---- W7 (#181): scraper data side (jobs on rustsale.db + catalog on administrative-catalog/catalog.db) ----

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

test("the W7 scraper catalog opens a second DbRef for administrative-catalog/catalog.db and closes it on probe failure", async () => {
  await fresh();
  const { core, calls, opened, closed } = fakeCore((op) => {
    if (op === "googleMapsMore.countryStatus") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  expect(SCRAPER_CATALOG_KEYS).toHaveLength(5);
  expect(opened).toEqual([CATALOG_DB_PATH]);
  expect(closed).toEqual([{ h: 11, path: CATALOG_DB_PATH }]);
  for (const key of SCRAPER_CATALOG_KEYS) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of SCRAPER_JOB_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired.notes.join(" ")).toContain("Scraper catalog left on the native core: googleMapsMore.countryStatus: unsupported op");
  expect(calls.find((c) => c.op === "googleMapsMore.countryStatus")?.args).toEqual({ h: 11, country_code: "VN" });

  await fresh();
  const openFails = fakeCore(() => true, {
    openDb: async () => {
      throw new WorkerError("APP_ERROR", "unable to open database file", true);
    },
  });
  const wired2 = await connectWorker({ start: async () => openFails.core });
  for (const key of SCRAPER_CATALOG_KEYS) {
    expect(wired2.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of SCRAPER_JOB_KEYS) expect(backendFor(key)).toBe("rul");
  expect(wired2.notes.join(" ")).toContain(`open ${CATALOG_DB_PATH}`);
});

test("W7 routes jobs to rustsale.db (h:7), catalog queries to catalog.db (h:11), static ops with no handle, and engine scraper ops to EngineClient", async () => {
  await fresh();
  const engineCalls: Array<{ op: string; args: Record<string, unknown> | undefined }> = [];
  const { core, calls, opened } = fakeCore();
  const wired = await connectWorker({
    start: async () => core,
    engineCall: async (op, args) => {
      engineCalls.push({ op, args });
      return { ok: true };
    },
  });
  expect(opened).toEqual([CATALOG_DB_PATH]);
  expect(SCRAPER_KEYS).toHaveLength(9);
  for (const key of SCRAPER_KEYS) {
    expect(wired.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
  expect(SCRAPER_ENGINE_FALLBACK).toContain("GoogleMaps.resultsPage");
  expect(SCRAPER_ENGINE_FALLBACK).toContain("GoogleMapsMore.planGrid");
  for (const key of SCRAPER_NATIVE_FALLBACK) {
    if (ENGINE_BRIDGE_KEYS.includes(key)) {
      expect(wired.keys).toContain(key);
      expect(backendFor(key)).toBe("rul");
    } else {
      // `GoogleMapsMore.loadCountry` is served directly via `netEngine.ts` (`catalog.loadCountry`).
      expect(wired.keys).not.toContain(key);
      expect(backendFor(key)).toBe("legacy");
    }
  }

  const GoogleMaps = routed("GoogleMaps", () => ({}) as never) as unknown as {
    getJob(id: string): Promise<unknown>;
    pauseJob(id: string): Promise<unknown>;
  };
  const GoogleMapsMore = routed("GoogleMapsMore", () => ({}) as never) as unknown as {
    countryStatus(cc: string): Promise<unknown>;
    presetProvinces(): Promise<unknown>;
    countries(): Promise<unknown>;
    planGrid(bbox: number[], stepKm: number): Promise<unknown>;
  };
  const ConversationNetwork = routed("ConversationNetwork", () => ({}) as never) as unknown as {
    importGroupMembers(req: Record<string, unknown>): Promise<unknown>;
  };
  const Zalo = routed("Zalo", () => ({}) as never) as unknown as {
    verifySession(imei: string): Promise<unknown>;
  };
  calls.length = 0;
  await GoogleMaps.getJob("job-9");
  await GoogleMapsMore.countryStatus("VN");
  await GoogleMapsMore.presetProvinces();
  await GoogleMapsMore.countries();
  await GoogleMaps.pauseJob("job-9");
  await GoogleMapsMore.planGrid([10, 11, 106, 107], 2);
  await ConversationNetwork.importGroupMembers({ conversation_id: 5, members: [], category_ids: [], group_title: "G" });
  await Zalo.verifySession("imei-7");
  expect(calls).toEqual([
    { op: "googleMaps.getJob", args: { job_id: "job-9", h: 7 } },
    { op: "googleMapsMore.countryStatus", args: { country_code: "VN", h: 11 } },
    { op: "googleMapsMore.presetProvinces", args: {} },
    { op: "googleMapsMore.countries", args: {} },
  ]);
  expect(engineCalls).toEqual([
    { op: "googleMaps.pauseJob", args: { job_id: "job-9" } },
    { op: "googleMapsMore.planGrid", args: { bbox: [10, 11, 106, 107], step_km: 2 } },
    { op: "conversationNetwork.importGroupMembers", args: { conversation_id: 5, members: [], category_ids: [], group_title: "G" } },
    { op: "zalo.verifySession", args: { imei: "imei-7" } },
  ]);
});

test("a binary without the #303 shell ops keeps the 5 notification/tray commands native, while currency, language and autostart stay on the worker", async () => {
  await fresh();
  const { core, calls } = fakeCore((op) => {
    if (op === "settings.tray") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => core });
  for (const key of SETTINGS_NATIVE_FALLBACK) {
    expect(wired.keys).not.toContain(key);
    expect(backendFor(key)).toBe("legacy");
  }
  for (const key of [...SETTINGS_KEYS, ...SETTINGS_AUTOSTART_KEYS]) expect(backendFor(key)).toBe("rul");
  expect(wired.notes.join(" ")).toContain("Settings shell left on the native core");
  expect(calls.some((c) => c.op === "settings.tray")).toBe(true);
});

// ---- #331 root-cause guard: every command the production app calls is wired ----

test("every Namespace.command and viaPort key the production app calls is wired when the worker connects for real", async () => {
  await fresh();
  // A real connect: no setRouteAllForTests, with the data dir (so the media keys are wired too), a worker that has every op.
  const wired = await connectWorker({ start: async () => fakeCore().core, dataDir: async () => "/tmp/rs-wire-guard" });
  // CORE_CALL_SITES comes from scripts/v4/nsh-capabilities/call-sites.ts (a scan of app/**, minus the six crmPages fallbacks).
  expect(CORE_CALL_SITES.length).toBeGreaterThan(100);
  const unwired = CORE_CALL_SITES.filter((key) => !wired.keys.includes(key));
  expect(unwired).toEqual([]);
  expect(CORE_CALL_SITES.filter((key) => backendFor(key) !== "rul")).toEqual([]);
});

test("the guard would have caught the B1 gap: an old binary that lacks a group shows up as unwired, never as a silent legacy call", async () => {
  await fresh();
  const lacks = fakeCore((op) => {
    if (op === "conversations.timeline") throw new WorkerError(-104, "unsupported op", true);
    return true;
  });
  const wired = await connectWorker({ start: async () => lacks.core, dataDir: async () => "/tmp/rs-wire-guard" });
  expect(CORE_CALL_SITES.filter((key) => !wired.keys.includes(key))).toEqual([...CONV_TIMELINE_KEYS].sort());
});

test("RS #564: Settings.storage* routes to daemon target via workerWire and maps -104/-300 errors", async () => {
  await fresh();
  const daemonCalls: Array<{ target: string; op: string; args?: Record<string, unknown> }> = [];
  const { core } = fakeCore();
  const wired = await connectWorker({
    start: async () => core,
    daemonCall: async (target, op, args) => {
      daemonCalls.push({ target, op, args });
      if (op === "storage.summary") {
        return {
          totalBytes: 1000,
          reclaimableBytes: 400,
          mediaCacheLimitBytes: 1073741824,
          categories: {
            database: { bytes: 600, fileCount: 2 },
            media: { bytes: 200, fileCount: 3, redownloadableBytes: 200, redownloadableCount: 3 },
            thumbs: { bytes: 100, fileCount: 4 },
            scraperProfiles: { bytes: 50, fileCount: 1 },
            otherCache: { bytes: 50, fileCount: 2 },
          },
          breakdown: {
            openCacheBytes: 30,
            openCacheCount: 1,
            exportsBytes: 0,
            exportsCount: 0,
            oldLogsBytes: 20,
            oldLogsCount: 1,
            preBackupsBytes: 0,
            preBackupsCount: 0,
            inactiveScraperProfilesBytes: 50,
            inactiveScraperProfilesCount: 1,
          },
          dbStats: { dbBytes: 500, walBytes: 100, shmBytes: 0, autoVacuum: 2, fts5Enabled: true },
        };
      }
      if (op === "storage.setLimit" && args?.mediaCacheLimitBytes === -1) {
        throw new WorkerError(-300, "invalid_request", true);
      }
      if (op === "storage.clearCache") {
        throw new WorkerError(-104, "unsupported op", true);
      }
      return { mediaCacheLimitBytes: args?.mediaCacheLimitBytes ?? 0, evictedFiles: 0, freedBytes: 0, summary: {} };
    },
  });
  for (const key of SETTINGS_STORAGE_KEYS) {
    expect(wired.keys).toContain(key);
    expect(backendFor(key)).toBe("rul");
  }
  const SettingsProxy = routed("Settings", () => ({}) as never) as unknown as {
    storageSummary(): Promise<{ totalBytes: number }>;
    storageSetLimit(a: { mediaCacheLimitBytes: number }): Promise<unknown>;
    storageClearCache(a: { scopes: string[] }): Promise<unknown>;
  };
  const summary = await SettingsProxy.storageSummary();
  expect(summary.totalBytes).toBe(1000);
  await expect(SettingsProxy.storageSetLimit({ mediaCacheLimitBytes: -1 })).rejects.toMatchObject({ code: "invalid_request" });
  await expect(SettingsProxy.storageClearCache({ scopes: ["thumbs"] })).rejects.toMatchObject({ code: "unsupported_op" });
  expect(daemonCalls.map((c) => `${c.target}:${c.op}`)).toEqual([
    "daemon:storage.summary",
    "daemon:storage.setLimit",
    "daemon:storage.clearCache",
  ]);
});
