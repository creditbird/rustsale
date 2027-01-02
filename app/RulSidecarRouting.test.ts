// RS-V4 #380 (M4): verifies app/ TSX routes all 4 non-WA clusters to the 4 pure-Rul sidecars
// (`rustsale-{license,util,scraper,media}-worker`), leaving ONLY the 5 WA ops on `rsale-wa-worker`.
import { expect, test } from "nsh/test";
import {
  RUL_SIDECAR_KINDS,
  RUL_SIDECAR_SPECS,
  RulSidecarClient,
  resolveRulSidecarCommand,
  type RulSidecarKind,
} from "./sidecars/rulSidecar";
import { onLocalEvent } from "./stores/coreEvents";
import {
  ENGINE_WHATSAPP_KEYS,
  clearChannelRoutingCache,
  engineHandlers,
  rememberConversationChannel,
} from "./stores/engineBridge";
import { useEngineCaller } from "./stores/engineOps";
import { loadLicenseStatus, refreshLicenseVerification } from "./stores/license";
import { realMediaDeps } from "./stores/mediaSpool";
import { discoverPagesChecked, loadCountryStatus, saveDiscoveredPage } from "./stores/netEngine";
import {
  resetAllRulSidecarOverrides,
  useRulSidecarCaller,
} from "./stores/rulSidecars";
import { useZaloWorkerCaller } from "./stores/zaloOps";
import type { ChildLike } from "./worker/client";

function cleanup(): void {
  useEngineCaller(null);
  useZaloWorkerCaller(null);
  resetAllRulSidecarOverrides();
  clearChannelRoutingCache();
}

function makeFakeChild(): ChildLike & { emitStdout(line: string): void; written: string[] } {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const written: string[] = [];
  const fire = (event: string, payload: unknown): void => {
    for (const fn of listeners.get(event) ?? []) fn(payload);
  };
  return {
    pid: 4242,
    written,
    write(data: string) {
      written.push(data);
      const lines = data.split("\n").filter((l) => l.trim() !== "");
      for (const line of lines) {
        const msg = JSON.parse(line) as { id?: unknown; op?: string };
        if (msg.op === "ping") {
          setTimeout(() => fire("stdout", JSON.stringify({ id: msg.id, ok: "pong" })), 0);
        }
      }
    },
    end() {
      setTimeout(() => fire("exit", { code: 0, signal: null }), 0);
    },
    kill() {
      setTimeout(() => fire("exit", { code: 0, signal: "SIGTERM" }), 0);
    },
    on(event: string, handler: (payload: never) => void) {
      const list = listeners.get(event) ?? [];
      list.push(handler as unknown as (payload: unknown) => void);
      listeners.set(event, list);
      return () => {
        const cur = listeners.get(event);
        if (!cur) return;
        const idx = cur.indexOf(handler as unknown as (payload: unknown) => void);
        if (idx >= 0) cur.splice(idx, 1);
      };
    },
    emitStdout(line: string) {
      fire("stdout", line);
    },
  };
}

test("resolveRulSidecarCommand supports packaged defaults, env map override, explicit command, and rejects relative paths", () => {
  for (const kind of RUL_SIDECAR_KINDS) {
    const spec = RUL_SIDECAR_SPECS[kind];
    expect(resolveRulSidecarCommand(kind, undefined, "linux")).toBe(spec.program);
    expect(
      resolveRulSidecarCommand(kind, undefined, "linux", { [spec.envVar]: `/tmp/custom-${spec.fileName}` }),
    ).toBe(`/tmp/custom-${spec.fileName}`);
    expect(resolveRulSidecarCommand(kind, `/usr/local/bin/${spec.fileName}`, "linux")).toBe(
      `/usr/local/bin/${spec.fileName}`,
    );
    let threw = false;
    try {
      resolveRulSidecarCommand(kind, spec.fileName, "linux");
    } catch (e) {
      threw = String(e).includes("not an absolute path");
    }
    expect(threw).toBe(true);
  }
});

test("routes all 4 non-WA clusters to dedicated pure-Rul sidecars, leaving ONLY 5 WA ops on rsale-wa-worker", async () => {
  cleanup();
  try {
    const calls: Record<RulSidecarKind | "engine" | "zalo", string[]> = {
      license: [],
      util: [],
      scraper: [],
      media: [],
      engine: [],
      zalo: [],
    };

    useEngineCaller(async (op) => {
      calls.engine.push(op);
      return { ok: true };
    });
    useZaloWorkerCaller(async (op) => {
      calls.zalo.push(op);
      return { ok: true };
    });
    useRulSidecarCaller("license", async (op) => {
      calls.license.push(op);
      return {
        configured: false,
        authenticated: false,
        verified: false,
        user: null,
        verification: { allowed: false, reason: "unconfigured" },
      };
    });
    useRulSidecarCaller("util", async (op) => {
      calls.util.push(op);
      return { ok: true };
    });
    useRulSidecarCaller("scraper", async (op) => {
      calls.scraper.push(op);
      if (op === "facebook.discoverPages") return { pages: [], notice: null };
      return { ok: true };
    });
    useRulSidecarCaller("media", async (op) => {
      calls.media.push(op);
      return { qrPath: "/tmp/qr-spool/wa-1.png" };
    });

    // 1. License cluster -> rsale-license-worker
    await loadLicenseStatus();
    await refreshLicenseVerification();
    expect(calls.license).toEqual(["license.status", "license.refresh"]);

    // 2. NetEngine (Facebook discover/save + GeoNames catalog) -> rsale-scraper-worker
    await discoverPagesChecked("EAAB_TOKEN");
    await saveDiscoveredPage({ pageRef: "ref-1", name: "My Page", avatarUrl: null });
    await loadCountryStatus("VN", false);
    expect(calls.scraper).toEqual([
      "facebook.discoverPages",
      "facebook.saveAccount",
      "catalog.loadCountry",
    ]);

    // 3. MediaSpool (6 ops) -> rsale-media-worker
    const mediaDeps = realMediaDeps();
    await mediaDeps.engine.call("conversationNetwork.stageAttachmentPaths", { conversationId: 1, paths: [] });
    await mediaDeps.engine.call("conversationNetwork.discardStagedAttachment", { stagedAttachmentId: "stage-1" });
    await mediaDeps.engine.call("conversationNetwork.downloadAttachment", { attachmentId: 1 });
    await mediaDeps.engine.call("conversationNetwork.stageFromAttachment", { conversationId: 2, attachmentId: 1 });
    await mediaDeps.engine.call("conversationNetwork.stagedAttachmentInfo", { stagedAttachmentId: "stage-1" });
    await mediaDeps.engine.call("conversationNetwork.whatsappQrPngPath", { qrRaw: "2@qr" });

    // 4. EngineBridge handlers
    const handlers = engineHandlers();
    await handlers["Util.hardwareId"]([]);
    await handlers["ImportLeads.inspectFile"](["/tmp/a.xlsx"]);
    await handlers["ImportLeads.execute"]([{ file_path: "/tmp/a.xlsx" }]);
    await handlers["ImportLeads.discardFile"](["/tmp/a.xlsx"]);
    await handlers["Templates.testSmtpConnection"](["smtp.example.com", 587]);
    await handlers["Campaigns.sendEmailOutreach"]([1, 2, [3]]);
    expect(calls.util).toEqual([
      "util.hardwareId",
      "importLeads.inspectFile",
      "importLeads.execute",
      "importLeads.discardFile",
      "templates.testSmtpConnection",
      "campaigns.sendEmailOutreach",
    ]);

    await handlers["GoogleMaps.runtimeStatus"]([]);
    await handlers["GoogleMaps.createJob"]([{ mode: "text", keyword: "cafe" }]);
    await handlers["GoogleMaps.pauseJob"]([1]);
    await handlers["GoogleMaps.resumeJob"]([1]);
    await handlers["GoogleMaps.cancelJob"]([1]);
    await handlers["GoogleMaps.resultsPage"]([1]);
    await handlers["GoogleMapsMore.prepareRuntime"]([]);
    await handlers["GoogleMapsMore.retryFailedUnits"]([1]);
    await handlers["GoogleMapsMore.retryEmailEnrichment"]([1]);
    await handlers["GoogleMapsMore.planGrid"]([[0, 0, 1, 1], 5]);
    await handlers["GoogleMapsMore.resolveBounds"]([1581130]);
    await handlers["GoogleMapsMore.geocodeBbox"](["Hanoi", "VN"]);
    expect(calls.scraper.length).toBe(15);

    rememberConversationChannel(10, "whatsapp", 1);
    rememberConversationChannel(20, "zalo", 2);
    await handlers["ConversationActions.sendMessage"]([{ conversationId: 10, text: "hi wa" }]);
    await handlers["ConversationActions.sendBatch"]([{ conversationId: 10, parts: [] }]);
    await handlers["ConversationNetwork.startDirect"]([{ channelAccountId: 1, phoneOrExternalId: "8490" }]);
    await handlers["ConversationNetwork.forwardMessage"]([{ sourceMessageId: 1, targetConversationIds: [10] }]);
    await handlers["ConversationNetwork.importGroupMembers"]([{ conversation_id: 10, members: [] }]);
    await handlers["ConversationActions.sendMessage"]([{ conversationId: 20, text: "hi zalo" }]);

    expect(calls.media).toEqual([
      "conversationNetwork.stageAttachmentPaths",
      "conversationNetwork.discardStagedAttachment",
      "conversationNetwork.downloadAttachment",
      "conversationNetwork.stageFromAttachment",
      "conversationNetwork.stagedAttachmentInfo",
      "conversationNetwork.whatsappQrPngPath",
      "conversationActions.sendMessage",
      "conversationActions.sendBatch",
      "conversationNetwork.startDirect",
      "conversationNetwork.forwardMessage",
      "conversationNetwork.importGroupMembers",
    ]);
    expect(calls.zalo).toEqual(["conversationActions.sendMessage"]);

    // 5. WhatsApp cluster: ONLY these 5 ops hit rsale-wa-worker!
    await handlers["Campaigns.startWhatsappCampaign"]([7]);
    await handlers["ConversationNetwork.startWhatsappQr"](["att-1"]);
    await handlers["ConversationNetwork.cancelWhatsappQr"](["att-1"]);
    await handlers["ConversationNetwork.whatsappQrImage"](["2@raw"]);
    await handlers["ConversationNetwork.disconnectWhatsappAccount"]([1]);
    expect(ENGINE_WHATSAPP_KEYS.length).toBe(5);
    expect(calls.engine).toEqual([
      "campaigns.startWhatsappCampaign",
      "conversationNetwork.startWhatsappQr",
      "conversationNetwork.cancelWhatsappQr",
      "conversationNetwork.whatsappQrImage",
      "conversationNetwork.disconnectWhatsappAccount",
    ]);
  } finally {
    cleanup();
  }
});

test("backwards compatibility: useEngineCaller(fake) catches ops when no sidecar override is installed", async () => {
  cleanup();
  try {
    const seen: string[] = [];
    useEngineCaller(async (op) => {
      seen.push(op);
      return { ok: true };
    });
    const handlers = engineHandlers();
    await handlers["Util.hardwareId"]([]);
    await handlers["GoogleMaps.runtimeStatus"]([]);
    await handlers["ConversationNetwork.importGroupMembers"]([{ conversation_id: 1, members: [] }]);
    expect(seen).toEqual([
      "util.hardwareId",
      "googleMaps.runtimeStatus",
      "conversationNetwork.importGroupMembers",
    ]);
  } finally {
    cleanup();
  }
});

test("RulSidecarClient forwards unsolicited event lines to emitCoreEvent", async () => {
  cleanup();
  const child = makeFakeChild();
  const events: { name: string; data: unknown }[] = [];
  const off = onLocalEvent((name, data) => events.push({ name, data }));
  try {
    const client = new RulSidecarClient({
      kind: "scraper",
      dataDir: "/tmp/test-rsv4",
      spawn: () => child,
    });
    client.start();
    await new Promise((r) => setTimeout(r, 15));
    child.emitStdout(JSON.stringify({ event: "catalog-progress", data: { code: "VN", phase: "import", bytes_done: 42 } }));
    expect(events).toEqual([{ name: "catalog-progress", data: { code: "VN", phase: "import", bytes_done: 42 } }]);
    await client.stop();
  } finally {
    off();
    cleanup();
  }
});
