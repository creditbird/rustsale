// RS #732 (Track 3): Headless NSH tests for Settings -> AI Agents -> Push notifications (Webhooks)
// and typed `stores/webhooksOps.ts` client + validation + i18n parity.
import { expect, test } from "nsh/test";
import { CoreError } from "./stores/coreError";
import { t, type I18nKey } from "./stores/i18n";
import {
  createWebhook,
  deleteWebhook,
  isWebhookUnsupportedError,
  listWebhooks,
  normalizeWebhookTestResult,
  parseConversationIdsCsv,
  parseSecondsField,
  parseSenderExternalIdsCsv,
  setWebhooksCallerForTest,
  testWebhook,
  updateWebhook,
  validateWebhookUrlInput,
  type WebhookRecord,
} from "./stores/webhooksOps";
import { eventually } from "./testing";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore, type TestOverrides } from "./test/testCore";
import webhooksSectionUrl from "./components/settings/WebhooksSection.tsx?url";

const dir = `/tmp/rustsale-v4-mol732-${Date.now()}`;

interface RpcCallLog {
  op: string;
  args: Record<string, unknown>;
}

const SAMPLE_ACCOUNTS = [
  {
    id: 11,
    channel: "zalo",
    providerAccountKey: "1000000000000000101",
    displayName: "Zalo Sales 1",
    label: "Sales Zalo",
    colorTag: "blue",
    isDefault: true,
    enabled: true,
    connectionStatus: "connected",
    workerRunning: true,
    status: "running",
  },
  {
    id: 22,
    channel: "whatsapp",
    providerAccountKey: "+84900000101",
    displayName: "WA Support",
    label: "CSKH WA",
    colorTag: "emerald",
    isDefault: true,
    enabled: true,
    connectionStatus: "connected",
    workerRunning: true,
    status: "running",
  },
  {
    id: 33,
    channel: "telegram",
    providerAccountKey: "tg_1000000033",
    displayName: "TG Bot",
    label: "Bot Telegram",
    colorTag: "cyan",
    isDefault: false,
    enabled: true,
    connectionStatus: "connected",
    workerRunning: true,
    status: "running",
  },
];

function makeWebhook(patch: Partial<WebhookRecord> & { id: number; name: string }): WebhookRecord {
  return {
    clientName: "desktop",
    enabled: true,
    urlMasked: "https://hooks.example.com/rsale/***",
    hasSigningSecret: false,
    channels: [],
    accountIds: [],
    includeGroups: false,
    conversationIds: [],
    senderExternalIds: [],
    projectCode: "",
    debounceMs: 8000,
    maxWaitMs: 30000,
    lastStatus: null,
    lastHttpCode: null,
    lastErrorCode: null,
    lastDeliveredAt: null,
    failureCount: 0,
    createdAt: "2026-12-28T08:00:00Z",
    updatedAt: "2026-12-28T08:00:00Z",
    ...patch,
  };
}

function fakeDaemon(initialWebhooks: WebhookRecord[] = [], over: TestOverrides = {}) {
  const calls: RpcCallLog[] = [];
  let webhooks: WebhookRecord[] = initialWebhooks.map((w) => ({ ...w }));
  let nextId = Math.max(0, ...webhooks.map((w) => w.id)) + 1;

  const status = {
    daemon: { reachable: true, port: 8787 },
    endpoints: {
      mcp: "http://127.0.0.1:8787/mcp",
      skill: "http://127.0.0.1:8787/skill.md",
      llms: "http://127.0.0.1:8787/llms.txt",
    },
    token: { present: true, client: "cli", scopes: ["inbox", "read", "webhooks"], disabled: false },
    skill: { path: "/home/u/.local/share/rsale/skills/rsale" },
    clients: [{ id: "cursor", label: "Cursor", detected: true, registered: true, skillInstalled: true }],
  };

  const base: TestOverrides = {
    "Accounts.list": () => SAMPLE_ACCOUNTS,
    "Accounts.health": () => ({ poolMax: 32, activeCount: SAMPLE_ACCOUNTS.length, ephemeralCount: 0, accounts: SAMPLE_ACCOUNTS }),
    "agent.status": () => status,
    "agent.tokens.list": () => [],
    "webhooks.list": () => webhooks.map((w) => ({ ...w })),
    "webhooks.create": (a: Record<string, unknown>) => {
      const id = nextId++;
      const rawUrl = String(a.url ?? "");
      const masked = rawUrl.replace(/^(https?:\/\/[^/]+).*$/i, "$1/***");
      const created = makeWebhook({
        id,
        name: String(a.name ?? ""),
        enabled: a.enabled !== false,
        urlMasked: masked,
        hasSigningSecret: typeof a.signingSecret === "string" && a.signingSecret !== "",
        channels: Array.isArray(a.channels) ? (a.channels as WebhookRecord["channels"]) : [],
        accountIds: Array.isArray(a.accountIds) ? (a.accountIds as number[]) : [],
        includeGroups: a.includeGroups === true,
        conversationIds: Array.isArray(a.conversationIds) ? (a.conversationIds as number[]) : [],
        senderExternalIds: Array.isArray(a.senderExternalIds) ? (a.senderExternalIds as string[]) : [],
        projectCode: typeof a.projectCode === "string" ? a.projectCode : "",
        debounceMs: typeof a.debounceMs === "number" ? a.debounceMs : 8000,
        maxWaitMs: typeof a.maxWaitMs === "number" ? a.maxWaitMs : 30000,
      });
      webhooks = [...webhooks, created];
      return created;
    },
    "webhooks.update": (a: Record<string, unknown>) => {
      const id = Number(a.id);
      const idx = webhooks.findIndex((w) => w.id === id);
      if (idx < 0) throw new CoreError("not_found", `webhook ${id} not found`);
      const cur = webhooks[idx]!;
      const next: WebhookRecord = {
        ...cur,
        ...(typeof a.name === "string" ? { name: a.name } : {}),
        ...(typeof a.url === "string" && a.url !== ""
          ? { urlMasked: a.url.replace(/^(https?:\/\/[^/]+).*$/i, "$1/***") }
          : {}),
        ...(a.clearSigningSecret === true
          ? { hasSigningSecret: false }
          : typeof a.signingSecret === "string" && a.signingSecret !== ""
            ? { hasSigningSecret: true }
            : {}),
        ...(typeof a.enabled === "boolean" ? { enabled: a.enabled } : {}),
        ...(Array.isArray(a.channels) ? { channels: a.channels as WebhookRecord["channels"] } : {}),
        ...(Array.isArray(a.accountIds) ? { accountIds: a.accountIds as number[] } : {}),
        ...(typeof a.includeGroups === "boolean" ? { includeGroups: a.includeGroups } : {}),
        ...(Array.isArray(a.conversationIds) ? { conversationIds: a.conversationIds as number[] } : {}),
        ...(Array.isArray(a.senderExternalIds) ? { senderExternalIds: a.senderExternalIds as string[] } : {}),
        ...(typeof a.projectCode === "string" ? { projectCode: a.projectCode } : {}),
        ...(typeof a.debounceMs === "number" ? { debounceMs: a.debounceMs } : {}),
        ...(typeof a.maxWaitMs === "number" ? { maxWaitMs: a.maxWaitMs } : {}),
        updatedAt: "2026-12-28T10:00:00Z",
      };
      webhooks = webhooks.map((w) => (w.id === id ? next : w));
      return next;
    },
    "webhooks.delete": (a: Record<string, unknown>) => {
      const id = Number(a.id);
      webhooks = webhooks.filter((w) => w.id !== id);
      return { deleted: true, id };
    },
    "webhooks.test": (a: Record<string, unknown>) => {
      const id = Number(a.id);
      webhooks = webhooks.map((w) =>
        w.id === id
          ? {
              ...w,
              lastStatus: "ok",
              lastHttpCode: 200,
              lastErrorCode: null,
              lastDeliveredAt: "2026-12-28T11:30:00Z",
              failureCount: 0,
            }
          : w,
      );
      return { ok: true, id, status: "ok", httpCode: 200, errorCode: null, latencyMs: 42 };
    },
    ...over,
  };

  const overrides: TestOverrides = {};
  for (const [op, fn] of Object.entries(base)) {
    overrides[op] = (args: Record<string, unknown>) => {
      calls.push({ op, args });
      return fn(args);
    };
  }
  return {
    calls,
    overrides,
    getWebhooks: () => webhooks,
    setWebhooks: (next: WebhookRecord[]) => {
      webhooks = next;
    },
    of: (op: string) => calls.filter((c) => c.op === op).map((c) => c.args),
  };
}

async function openAgentsWebhooks(overrides: TestOverrides, colorScheme?: "dark") {
  await Demo.prepare(dir);
  await startTestCore(dir);
  const app = await openTestApp({
    entry: "./harness/AiAgentsTestApp.tsx",
    overrides,
    ...(colorScheme ? { colorScheme } : {}),
  });
  await app.setViewport(1280, 800);
  await app.press("id:nav-settings");
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:webhooks-card");
  return app;
}

// ---------------------------------------------------------------------------
// 1. Unit tests for `webhooksOps.ts`, pure validators, and VI/EN i18n parity
// ---------------------------------------------------------------------------

test("webhooksOps: setWebhooksCallerForTest routes all 5 RPCs and preserves write-only omission rules", async () => {
  const seen: Array<{ target: string; op: string; args: Record<string, unknown> | undefined }> = [];
  setWebhooksCallerForTest(async (target, op, args) => {
    seen.push({ target, op, args });
    if (op === "webhooks.list") return [makeWebhook({ id: 1, name: "Hook A", hasSigningSecret: true })];
    if (op === "webhooks.create") return makeWebhook({ id: 2, name: String(args?.name ?? ""), hasSigningSecret: true });
    if (op === "webhooks.update") return makeWebhook({ id: Number(args?.id ?? 2), name: String(args?.name ?? "Hook B") });
    if (op === "webhooks.delete") return { deleted: true, id: Number(args?.id ?? 2) };
    if (op === "webhooks.test") return { ok: true, id: 2, status: "ok", httpCode: 204, errorCode: null, latencyMs: 19 };
    throw new CoreError("unsupported_op", `unknown op ${op}`);
  });
  try {
    const listed = await listWebhooks({ enabled: true, channel: "zalo" });
    expect(listed.length).toBe(1);
    expect(listed[0]!.hasSigningSecret).toBe(true);

    const created = await createWebhook({
      name: "  Hook B ",
      url: "https://hooks.example.com/in",
      signingSecret: "sec_sample_123",
      includeGroups: false,
      debounceMs: 8000,
    });
    expect(created.id).toBe(2);
    expect(seen[1]).toMatchObject({ target: "daemon", op: "webhooks.create" });
    expect(seen[1]!.args).toMatchObject({ name: "Hook B", url: "https://hooks.example.com/in", signingSecret: "sec_sample_123" });

    // Edit with blank url and blank signingSecret MUST omit both keys.
    await updateWebhook({ id: 2, name: "Hook B2", url: "   ", signingSecret: "" });
    expect(seen[2]!.op).toBe("webhooks.update");
    expect("url" in (seen[2]!.args ?? {})).toBe(false);
    expect("signingSecret" in (seen[2]!.args ?? {})).toBe(false);

    // Edit with clearSigningSecret sends clearSigningSecret: true and omits signingSecret.
    await updateWebhook({ id: 2, clearSigningSecret: true, signingSecret: "ignored" });
    expect(seen[3]!.args).toEqual({ id: 2, clearSigningSecret: true });

    const tested = await testWebhook(2);
    expect(tested).toEqual({ ok: true, id: 2, status: "ok", httpCode: 204, errorCode: null, latencyMs: 19 });

    const del = await deleteWebhook(2);
    expect(del).toEqual({ deleted: true, id: 2 });
  } finally {
    setWebhooksCallerForTest(null);
  }
});

test("webhooksOps: URL/CSV/seconds validators and unsupported error detection", () => {
  expect(validateWebhookUrlInput("https://hooks.example.com/rsale", true)).toBe(null);
  expect(validateWebhookUrlInput("http://127.0.0.1:8787/hook", true)).toBe(null);
  expect(validateWebhookUrlInput("http://localhost:3000/webhook", true)).toBe(null);
  expect(validateWebhookUrlInput("http://[::1]:9000/push", true)).toBe(null);
  expect(validateWebhookUrlInput("", false)).toBe(null);
  expect(validateWebhookUrlInput("", true)).toBe("required");
  expect(validateWebhookUrlInput("https://hooks.example.com/a b", true)).toBe("whitespace");
  expect(validateWebhookUrlInput("http://hooks.example.com/insecure", true)).toBe("invalid_scheme");
  expect(validateWebhookUrlInput("http://localhost.example.com/spoof", true)).toBe("invalid_scheme");
  expect(validateWebhookUrlInput("ftp://hooks.example.com/x", true)).toBe("invalid_scheme");

  expect(parseConversationIdsCsv("")).toEqual({ ok: true, ids: [] });
  expect(parseConversationIdsCsv("101, 202, 101")).toEqual({ ok: true, ids: [101, 202] });
  expect(parseConversationIdsCsv("101, abc")).toEqual({ ok: false, invalidToken: "abc" });
  expect(parseConversationIdsCsv("0")).toEqual({ ok: false, invalidToken: "0" });
  expect(parseConversationIdsCsv("-4")).toEqual({ ok: false, invalidToken: "-4" });

  expect(parseSenderExternalIdsCsv(" 0900000111 , lead@example.com , 0900000111 ")).toEqual([
    "0900000111",
    "lead@example.com",
  ]);

  expect(parseSecondsField("", 0, 120, 8)).toEqual({ ok: true, ms: 8000 });
  expect(parseSecondsField("12.5", 0, 120, 8)).toEqual({ ok: true, ms: 12500 });
  expect(parseSecondsField("-1", 0, 120, 8)).toEqual({ ok: false });
  expect(parseSecondsField("121", 0, 120, 8)).toEqual({ ok: false });

  expect(isWebhookUnsupportedError(new CoreError("unsupported_op", "unknown op webhooks.list"))).toBe(true);
  expect(isWebhookUnsupportedError({ code: -104, message: "not implemented" })).toBe(true);
  expect(isWebhookUnsupportedError(new CoreError("unavailable", "daemon down"))).toBe(false);
});

test("webhooksOps: normalizeWebhookTestResult handles pending, ok, and error replies", () => {
  expect(
    normalizeWebhookTestResult(
      { ok: true, id: 7, status: "pending", pending: true, httpCode: null, errorCode: null, latencyMs: 26 },
      7,
    ),
  ).toEqual({
    ok: true,
    id: 7,
    status: "pending",
    pending: true,
    httpCode: null,
    errorCode: null,
    latencyMs: 26,
  });

  // `status: "pending"` alone (snake_case latency_ms + fallbackId)
  expect(normalizeWebhookTestResult({ status: "pending", latency_ms: 28 }, 9)).toEqual({
    ok: true,
    id: 9,
    status: "pending",
    pending: true,
    httpCode: null,
    errorCode: null,
    latencyMs: 28,
  });

  // `pending: true` flag alone without status string
  expect(normalizeWebhookTestResult({ pending: true, id: 10 }, 0)).toEqual({
    ok: true,
    id: 10,
    status: "pending",
    pending: true,
    httpCode: null,
    errorCode: null,
    latencyMs: 0,
  });

  // Fast ok and error replies keep exact non-pending shape
  expect(
    normalizeWebhookTestResult({ ok: true, id: 3, status: "ok", httpCode: 200, errorCode: null, latencyMs: 12 }, 3),
  ).toEqual({
    ok: true,
    id: 3,
    status: "ok",
    httpCode: 200,
    errorCode: null,
    latencyMs: 12,
  });

  expect(
    normalizeWebhookTestResult({ ok: false, id: 4, status: "error", httpCode: 502, errorCode: "BAD_GATEWAY", latencyMs: 18 }, 4),
  ).toEqual({
    ok: false,
    id: 4,
    status: "error",
    httpCode: 502,
    errorCode: "BAD_GATEWAY",
    latencyMs: 18,
  });
});

test("i18n: webhooks keys and full preset hint are translated in both VI and EN", () => {
  expect(t("settings.agents.presetHint.full", "vi").toLowerCase()).toContain("webhook");
  expect(t("settings.agents.presetHint.full", "en").toLowerCase()).toContain("webhook");
  const keys: I18nKey[] = [
    "settings.webhooks.heading",
    "settings.webhooks.add",
    "settings.webhooks.emptyTitle",
    "settings.webhooks.unsupportedTitle",
    "settings.webhooks.allChannels",
    "settings.webhooks.allAccounts",
    "settings.webhooks.directOnly",
    "settings.webhooks.includeGroupsYes",
    "settings.webhooks.statusNever",
    "settings.webhooks.test",
    "settings.webhooks.testPending",
    "settings.webhooks.clearSecret",
    "settings.webhooks.deleteTitle",
  ];
  for (const k of keys) {
    expect(t(k, "vi").trim().length).toBeGreaterThan(0);
    expect(t(k, "en").trim().length).toBeGreaterThan(0);
    expect(t(k, "vi")).not.toBe(t(k, "en"));
  }
});

test("WebhooksSection static guard: 0 raw hex, 0 transition-all, 0 console.log", async () => {
  const res = await fetch(webhooksSectionUrl);
  expect(res.ok).toBe(true);
  const src = (await res.text()).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  expect(/#[0-9a-fA-F]{3,8}\b/.test(src)).toBe(false);
  expect(/transition-all/.test(src)).toBe(false);
  expect(/console\.log/.test(src)).toBe(false);
});

// ---------------------------------------------------------------------------
// 2. Headless UI E2E tests inside real Settings -> AI Agents tab
// ---------------------------------------------------------------------------

test("Webhooks UI: empty state, create modal with channels/accounts/filters, validation & secret wipe on close", async () => {
  const d = fakeDaemon([]);
  const app = await openAgentsWebhooks(d.overrides);
  await app.waitFor("id:webhooks-empty");
  expect((await app.texts()).join("\n")).toContain("Chưa có webhook nào");

  // Open Add modal, enter secret URL + secret key, then cancel -> values must be wiped on reopen.
  await app.press("id:webhooks-empty-add");
  await app.waitFor("id:webhook-form-modal");
  await app.type("id:webhook-input-name", "Temp Hook");
  await app.type("id:webhook-input-url", "https://hooks.example.com/secret-token-xyz");
  await app.type("id:webhook-input-secret", "hmac_secret_should_vanish");
  await app.press("id:webhook-form-cancel");
  await app.waitFor("id:webhook-form-modal", { state: "gone" });

  // Reopen Add modal: previous URL & secret must be completely cleared.
  await app.press("id:webhooks-add-btn");
  await app.waitFor("id:webhook-form-modal");
  await app.type("id:webhook-input-name", "OpenMausBot CSKH");
  // Submitting without URL must fail validation (proves previous URL was wiped).
  await app.press("id:webhook-form-save");
  await app.waitFor("id:webhook-form-error");
  expect((await app.texts()).join("\n")).toContain("Vui lòng nhập URL đích.");
  expect(d.of("webhooks.create").length).toBe(0);

  // Invalid non-loopback HTTP URL rejected client-side.
  await app.type("id:webhook-input-url", "http://hooks.example.com/plain");
  await app.press("id:webhook-form-save");
  await eventually(async () => (await app.texts()).join("\n").includes("chỉ chấp nhận"));
  expect(d.of("webhooks.create").length).toBe(0);

  // Valid loopback URL + signing secret + channel & account chips + CSV filters.
  await app.clear("id:webhook-input-url");
  await app.type("id:webhook-input-url", "http://127.0.0.1:8788/hooks/rsale");
  await app.type("id:webhook-input-secret", "sample_hmac_key_732");

  // All 3 mock accounts visible initially; picking Zalo filters accounts to Zalo only.
  await app.waitFor("id:webhook-chip-acc-11");
  await app.waitFor("id:webhook-chip-acc-22");
  await app.waitFor("id:webhook-chip-acc-33");
  await app.press("id:webhook-chip-ch-zalo");
  await eventually(async () => (await app.count("id:webhook-chip-acc-22")) === 0);
  await app.press("id:webhook-chip-ch-whatsapp");
  await app.waitFor("id:webhook-chip-acc-22");
  await app.press("id:webhook-chip-acc-11");
  await app.press("id:webhook-chip-acc-22");

  // Invalid conversation IDs rejected client-side.
  await app.type("id:webhook-input-conv-ids", "101, bad");
  await app.press("id:webhook-form-save");
  await eventually(async () => (await app.texts()).join("\n").includes("số nguyên dương"));
  expect(d.of("webhooks.create").length).toBe(0);

  await app.clear("id:webhook-input-conv-ids");
  await app.type("id:webhook-input-conv-ids", "101, 202");
  await app.type("id:webhook-input-sender-ids", "0900000111, lead@example.com");
  await app.type("id:webhook-input-project", "RS-DEMO");

  // Default ignoreGroups checkbox is ON -> includeGroups: false; default debounce 8s -> 8000ms.
  await app.press("id:webhook-form-save");
  await app.waitFor("id:webhook-form-modal", { state: "gone" });

  const createdCalls = d.of("webhooks.create");
  expect(createdCalls.length).toBe(1);
  expect(createdCalls[0]).toEqual({
    name: "OpenMausBot CSKH",
    url: "http://127.0.0.1:8788/hooks/rsale",
    signingSecret: "sample_hmac_key_732",
    enabled: true,
    channels: ["zalo", "whatsapp"],
    accountIds: [11, 22],
    includeGroups: false,
    conversationIds: [101, 202],
    senderExternalIds: ["0900000111", "lead@example.com"],
    projectCode: "RS-DEMO",
    debounceMs: 8000,
    maxWaitMs: 30000,
  });

  // Row renders with HMAC badge, channel badges, resolved account labels, and filter summary.
  await app.waitFor("id:webhook-row-1");
  await app.waitFor("id:webhook-hmac-1");
  await app.waitFor("id:webhook-ch-1-zalo");
  await app.waitFor("id:webhook-ch-1-whatsapp");
  await app.waitFor("id:webhook-acc-1-11");
  await app.waitFor("id:webhook-acc-1-22");
  const texts = (await app.texts()).join("\n");
  expect(texts).toContain("OpenMausBot CSKH");
  expect(texts).toContain("http://127.0.0.1:8788/***");
  expect(texts).toContain("Zalo · Sales Zalo");
  expect(texts).toContain("WhatsApp · CSKH WA");
  expect(texts).toContain("Chỉ chat 1-1 · Gom 8s · 2 hội thoại · 2 khách · Dự án: RS-DEMO");
  expect(texts).not.toContain("sample_hmac_key_732");
});

test("Webhooks UI: multi-row badges, quick toggle, edit keeps url/secret & clearSigningSecret, test ok/fail, delete confirm", async () => {
  const initial: WebhookRecord[] = [
    makeWebhook({
      id: 1,
      name: "CRM Sync",
      enabled: true,
      urlMasked: "https://hooks.example.com/crm/***",
      hasSigningSecret: true,
      channels: ["zalo", "telegram"],
      accountIds: [11],
      includeGroups: false,
      debounceMs: 8000,
      lastStatus: "ok",
      lastHttpCode: 200,
      lastDeliveredAt: "2026-12-28T09:15:00Z",
    }),
    makeWebhook({
      id: 2,
      name: "Group Monitor",
      enabled: false,
      urlMasked: "http://127.0.0.1:9000/events",
      hasSigningSecret: false,
      channels: [],
      accountIds: [],
      includeGroups: true,
      debounceMs: 15000,
      lastStatus: "error",
      lastHttpCode: 502,
      lastErrorCode: "BAD_GATEWAY",
      failureCount: 3,
    }),
  ];

  let nextTestOk = true;
  const d = fakeDaemon(initial, {
    "webhooks.test": (a: Record<string, unknown>) => {
      const id = Number(a.id);
      if (nextTestOk) {
        d.setWebhooks(
          d.getWebhooks().map((w) =>
            w.id === id
              ? { ...w, lastStatus: "ok", lastHttpCode: 200, lastErrorCode: null, lastDeliveredAt: "2026-12-28T11:45:00Z", failureCount: 0 }
              : w,
          ),
        );
        return { ok: true, id, status: "ok", httpCode: 200, errorCode: null, latencyMs: 37 };
      }
      d.setWebhooks(
        d.getWebhooks().map((w) =>
          w.id === id
            ? { ...w, lastStatus: "error", lastHttpCode: 504, lastErrorCode: "TIMEOUT", failureCount: w.failureCount + 1 }
            : w,
        ),
      );
      return { ok: false, id, status: "error", httpCode: 504, errorCode: "TIMEOUT", latencyMs: 2500 };
    },
  });

  const app = await openAgentsWebhooks(d.overrides, "dark");
  await app.waitFor("id:webhook-row-1");
  await app.waitFor("id:webhook-row-2");

  let texts = (await app.texts()).join("\n");
  expect(texts).toContain("OK · 200");
  expect(texts).toContain("Lỗi · BAD_GATEWAY (3 lần lỗi)");
  expect(texts).toContain("Tất cả kênh");
  expect(texts).toContain("Tất cả tài khoản");
  expect(texts).toContain("Gồm cả nhóm · Gom 15s");
  expect(await app.count("id:webhook-hmac-1")).toBe(1);
  expect(await app.count("id:webhook-hmac-2")).toBe(0);

  // Quick toggle enabled on row 1 (true -> false).
  await app.press("id:webhook-toggle-1");
  await eventually(async () => d.of("webhooks.update").length === 1);
  expect(d.of("webhooks.update")[0]).toEqual({ id: 1, enabled: false });

  // Edit row 1 leaving URL & signingSecret blank -> must NOT send url or signingSecret.
  await app.press("id:webhook-edit-1");
  await app.waitFor("id:webhook-form-modal");
  await app.waitFor("id:webhook-edit-current-url");
  expect((await app.texts()).join("\n")).toContain("https://hooks.example.com/crm/***");
  await app.clear("id:webhook-input-name");
  await app.type("id:webhook-input-name", "CRM Sync v2");
  await app.press("id:webhook-form-save");
  await app.waitFor("id:webhook-form-modal", { state: "gone" });
  const editCall1 = d.of("webhooks.update")[1]!;
  expect(editCall1.id).toBe(1);
  expect(editCall1.name).toBe("CRM Sync v2");
  expect("url" in editCall1).toBe(false);
  expect("signingSecret" in editCall1).toBe(false);
  expect("clearSigningSecret" in editCall1).toBe(false);

  // Edit row 1 again and tick "Xoá khoá ký hiện tại" -> sends clearSigningSecret: true.
  await app.press("id:webhook-edit-1");
  await app.waitFor("id:webhook-clear-secret");
  await app.press("id:webhook-clear-secret");
  await app.press("id:webhook-form-save");
  await app.waitFor("id:webhook-form-modal", { state: "gone" });
  const editCall2 = d.of("webhooks.update")[2]!;
  expect(editCall2.clearSigningSecret).toBe(true);
  expect("signingSecret" in editCall2).toBe(false);
  await eventually(async () => (await app.count("id:webhook-hmac-1")) === 0);

  // Send Test: success on row 2 -> refreshes badge to OK · 200.
  nextTestOk = true;
  await app.press("id:webhook-test-2");
  await eventually(async () => (await app.texts()).join("\n").includes("HTTP 200 (37ms)"));
  expect(d.of("webhooks.test")[0]).toEqual({ id: 2 });

  // Send Test: failure on row 1 -> refreshes badge to Lỗi · TIMEOUT.
  nextTestOk = false;
  await app.press("id:webhook-test-1");
  await eventually(async () => (await app.texts()).join("\n").includes("TIMEOUT (2500ms)"));
  await eventually(async () => (await app.texts()).join("\n").includes("Lỗi · TIMEOUT (1 lần lỗi)"));

  // Delete row 2: cancel first, then confirm.
  await app.press("id:webhook-delete-2");
  await app.waitFor("id:webhook-delete-modal");
  await app.press("id:webhook-delete-cancel");
  await app.waitFor("id:webhook-delete-modal", { state: "gone" });
  expect(d.of("webhooks.delete").length).toBe(0);

  await app.press("id:webhook-delete-2");
  await app.waitFor("id:webhook-delete-confirm");
  await app.press("id:webhook-delete-confirm");
  await app.waitFor("id:webhook-delete-modal", { state: "gone" });
  await eventually(async () => (await app.count("id:webhook-row-2")) === 0);
  expect(d.of("webhooks.delete")).toEqual([{ id: 2 }]);
});

test("Webhooks UI: older daemon without webhooks.* shows unsupported notice without breaking AI Agents", async () => {
  const d = fakeDaemon([], {
    "webhooks.list": () => {
      throw new CoreError("unsupported_op", "unknown op webhooks.list");
    },
  });
  const app = await openAgentsWebhooks(d.overrides);
  await app.waitFor("id:agents-status-card");
  await app.waitFor("id:webhooks-unsupported");
  expect((await app.texts()).join("\n")).toContain("Dịch vụ nền chưa hỗ trợ Webhooks");

  const before = d.of("webhooks.list").length;
  await app.press("id:webhooks-unsupported-retry");
  await eventually(async () => d.of("webhooks.list").length > before);
});

test("Webhooks UI: leaving the AI Agents tab unmounts WebhooksSection and wipes transient url/secret", async () => {
  const d = fakeDaemon([]);
  const app = await openAgentsWebhooks(d.overrides);
  await app.waitFor("id:webhooks-empty");

  await app.press("id:webhooks-add-btn");
  await app.waitFor("id:webhook-form-modal");
  await app.type("id:webhook-input-name", "Tab Leave Hook");
  await app.type("id:webhook-input-url", "https://hooks.example.com/secret-tab-leave");
  await app.type("id:webhook-input-secret", "tab_leave_secret_732");

  // Close modal via header X button, switch to General tab and back to AI Agents, reopen modal: secrets must be gone.
  await app.press("id:webhook-form-modal-close");
  await app.waitFor("id:webhook-form-modal", { state: "gone" });
  await app.press("id:settings-tab-general");
  await app.waitFor("id:webhooks-card", { state: "gone" });
  await app.press("id:settings-tab-agents");
  await app.waitFor("id:webhooks-card");

  await app.press("id:webhooks-add-btn");
  await app.waitFor("id:webhook-form-modal");
  const texts = (await app.texts()).join("\n");
  expect(texts).not.toContain("secret-tab-leave");
  expect(texts).not.toContain("tab_leave_secret_732");
  await app.type("id:webhook-input-name", "After Leave");
  await app.press("id:webhook-form-save");
  await app.waitFor("id:webhook-form-error");
  expect((await app.texts()).join("\n")).toContain("Vui lòng nhập URL đích.");
  expect(d.of("webhooks.create").length).toBe(0);
});

test("Webhooks UI: test returning status pending shows info notice without false error, auto-refreshes, and cleans up timer on unmount", async () => {
  const initial: WebhookRecord[] = [
    makeWebhook({
      id: 1,
      name: "Slow Receiver",
      enabled: true,
      urlMasked: "https://example.com/slow-hook/***",
      lastStatus: null,
      lastHttpCode: null,
    }),
  ];

  const d = fakeDaemon(initial, {
    "webhooks.test": (a: Record<string, unknown>) => {
      const id = Number(a.id);
      // Simulate background worker finishing shortly after returning `pending`.
      d.setWebhooks(
        d.getWebhooks().map((w) =>
          w.id === id
            ? {
                ...w,
                lastStatus: "ok",
                lastHttpCode: 200,
                lastErrorCode: null,
                lastDeliveredAt: "2026-12-28T12:00:00Z",
                failureCount: 0,
              }
            : w,
        ),
      );
      return { ok: true, id, status: "pending", pending: true, httpCode: null, errorCode: null, latencyMs: 26 };
    },
  });

  const app = await openAgentsWebhooks(d.overrides);
  await app.waitFor("id:webhook-row-1");
  const listsBeforeTest = d.of("webhooks.list").length;

  await app.press("id:webhook-test-1");
  await eventually(async () => (await app.texts()).join("\n").includes(t("settings.webhooks.testPending", "vi")));

  const duringPending = (await app.texts()).join("\n");
  expect(duringPending).toContain(t("settings.webhooks.testPending", "vi"));
  expect(duringPending).not.toContain(t("settings.webhooks.testFail", "vi"));
  expect(duringPending).not.toContain(t("settings.webhooks.testError", "vi"));
  expect(d.of("webhooks.test")).toEqual([{ id: 1 }]);

  // Auto-refresh timer (~2000ms) calls webhooks.list and updates the row status badge.
  await app.wait(2200);
  await eventually(async () => d.of("webhooks.list").length > listsBeforeTest, 5000);
  await eventually(async () => (await app.texts()).join("\n").includes("OK · 200"), 3000);

  // Trigger another pending test and unmount immediately: cleanup() must cancel the timer so no extra webhooks.list fires.
  const listsBeforeUnmount = d.of("webhooks.list").length;
  await app.press("id:webhook-test-1");
  await eventually(async () => d.of("webhooks.test").length === 2);
  await app.press("id:settings-tab-general");
  await app.waitFor("id:webhooks-card", { state: "gone" });
  await app.wait(2300);
  expect(d.of("webhooks.list").length).toBe(listsBeforeUnmount);
});
