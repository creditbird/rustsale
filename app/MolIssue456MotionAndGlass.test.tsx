/**
 * RS #456 (Wave 1) — 150 ms Motion (ceiling <= 200 ms, reduceMotion()) + iOS-style frosted glass (`backdropFilter`,
 * blur <= 16px, NSH 0.10.1) on the 4 conversation channels (Zalo, WhatsApp, Messenger, Email).
 *
 * 1. Static guards over every file this issue touched (loaded through `?url`, 0 `nsh.json` widening):
 *    - every `duration-N` is 150 (never above 200), 0 `transition-all`, 0 `createMotion` duration > 200;
 *    - every `blur(Npx)` is <= 16px and no `backdropFilter` / `glassEffect` / `GLASS_*` / `BLUR_*` sits inside a `<List>` body;
 *    - the 7 `<Popover>`s, Select, Modal, Toast, Drawer, ImageGalleryModal, Composer and ThreadPanels honour `reduceMotion()`.
 * 2. E2E on the real Conversation screen for each channel, with and without reduced motion: emoji + quick-template popovers,
 *    the info drawer (enter / 150 ms exit / unmount) and the lightbox open, close on Escape and leave nothing behind.
 */
import { expect, open, test, type OpenOptions } from "nsh/test";
import { fakeSystem, gapModules } from "./gapFakes";
import { BLUR_BAR, BLUR_FLOAT, BLUR_HUD, BLUR_SCRIM, GLASS_HUD_STYLE, GLASS_SURFACE, MOTION_FAST, MOTION_OVERLAY, POPUP_FROM, POPUP_MOTION } from "./ui/recipes";
import srcRecipes from "./ui/recipes.ts?url";
import srcModal from "./ui/Modal.tsx?url";
import srcToast from "./ui/Toast.tsx?url";
import srcSelect from "./ui/Select.tsx?url";
import srcTooltip from "./ui/Tooltip.tsx?url";
import srcEmoji from "./components/conversation/EmojiStickerPopover.tsx?url";
import srcQuick from "./components/conversation/QuickTemplatesPanel.tsx?url";
import srcBubble from "./components/conversation/MessageBubble.tsx?url";
import srcGallery from "./components/conversation/ImageGalleryModal.tsx?url";
import srcDrawer from "./components/conversation/ConversationInfoDrawer.tsx?url";
import srcComposer from "./components/conversation/ComposerBox.tsx?url";
import srcThread from "./components/conversation/ThreadPanels.tsx?url";
import srcScreen from "./screens/ConversationScreen.tsx?url";

const SOURCES: Array<[string, string]> = [
  ["ui/recipes.ts", srcRecipes],
  ["ui/Modal.tsx", srcModal],
  ["ui/Toast.tsx", srcToast],
  ["ui/Select.tsx", srcSelect],
  ["ui/Tooltip.tsx", srcTooltip],
  ["components/conversation/EmojiStickerPopover.tsx", srcEmoji],
  ["components/conversation/QuickTemplatesPanel.tsx", srcQuick],
  ["components/conversation/MessageBubble.tsx", srcBubble],
  ["components/conversation/ImageGalleryModal.tsx", srcGallery],
  ["components/conversation/ConversationInfoDrawer.tsx", srcDrawer],
  ["components/conversation/ComposerBox.tsx", srcComposer],
  ["components/conversation/ThreadPanels.tsx", srcThread],
  ["screens/ConversationScreen.tsx", srcScreen],
];

const MAX_BLUR_PX = 16;
const MAX_DURATION_MS = 200;

async function load(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [name, url] of SOURCES) {
    const res = await fetch(url);
    expect(res.ok).toBe(true);
    out[name] = await res.text();
  }
  return out;
}

/** Drops `//` and block comments (keeps strings) so prose in doc comments is never scanned. */
export function stripComments(src: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === "\\") { out += next ?? ""; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "/" && next === "/") { while (i < src.length && src[i] !== "\n") i += 1; out += "\n"; continue; }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") out += "\n"; i += 1; }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out += ch;
  }
  return out;
}

/** The bodies of `<List ...> ... </List>` (rows are rendered there). */
export function listBodies(code: string): string[] {
  const bodies: string[] = [];
  const open = /<List(?=[\s>])/g;
  let m: RegExpExecArray | null;
  while ((m = open.exec(code)) !== null) {
    // find the end of the opening tag, skipping `{...}` attribute expressions and strings
    let i = m.index + 5;
    let depth = 0;
    let quote: string | null = null;
    let selfClosing = false;
    for (; i < code.length; i += 1) {
      const ch = code[i];
      if (quote !== null) { if (ch === "\\") i += 1; else if (ch === quote) quote = null; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { quote = ch; continue; }
      if (ch === "{") depth += 1;
      else if (ch === "}") depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === "/" && code[i + 1] === ">") { selfClosing = true; i += 2; break; }
      else if (depth === 0 && ch === ">") { i += 1; break; }
    }
    if (selfClosing) continue;
    let nest = 1;
    const tag = /<\/?List(?=[\s>])/g;
    tag.lastIndex = i;
    let t: RegExpExecArray | null;
    while ((t = tag.exec(code)) !== null) {
      nest += t[0].startsWith("</") ? -1 : 1;
      if (nest === 0) { bodies.push(code.slice(i, t.index)); break; }
    }
  }
  return bodies;
}

const count = (src: string, re: RegExp) => (src.match(re) ?? []).length;

// ---------------------------------------------------------------------------
// 1. Static guards
// ---------------------------------------------------------------------------

test("#456 guard self-test: listBodies sees a row body, stripComments hides prose", () => {
  const sample = `<List each={rows()} keyExtractor={(r) => r.id}>{(r) => <View style={{ backdropFilter: "blur(8px)" }} />}</List><View style={{ x: 1 }} />`;
  const bodies = listBodies(sample);
  expect(bodies.length).toBe(1);
  expect(bodies[0]).toContain("backdropFilter");
  expect(stripComments("a // blur(99px)\n/* duration-500 */ b")).not.toContain("blur(99px)");
  expect(stripComments("a // blur(99px)\n/* duration-500 */ b")).not.toContain("duration-500");
});

test("#456 motion tokens: 150ms everywhere, <= 200ms ceiling, 0 transition-all", async () => {
  expect(MOTION_FAST).toBe("duration-150 ease-out");
  expect(MOTION_OVERLAY).toBe("duration-150 ease-out");
  expect(POPUP_MOTION).toBe("transition duration-150 ease-out");
  expect(POPUP_FROM).toBe("opacity-0 scale-95");
  const files = await load();
  for (const [name, raw] of Object.entries(files)) {
    const code = stripComments(raw);
    for (const m of code.matchAll(/duration-(\d+)/g)) {
      expect({ name, ms: Number(m[1]) <= MAX_DURATION_MS }).toEqual({ name, ms: true });
      expect({ name, ms: m[1] }).toEqual({ name, ms: "150" });
    }
    for (const m of code.matchAll(/duration-\[(\d+(?:\.\d+)?)(ms|s)\]/g)) {
      const ms = m[2] === "s" ? Number(m[1]) * 1000 : Number(m[1]);
      expect({ name, ok: ms <= MAX_DURATION_MS }).toEqual({ name, ok: true });
    }
    for (const m of code.matchAll(/\bduration:\s*(\d+)/g)) {
      expect({ name, ms: Number(m[1]) }).toEqual({ name, ms: 150 });
    }
    expect({ name, all: /transition-all|transitionProperty:\s*["']all["']/.test(code) }).toEqual({ name, all: false });
  }
});

test("#456 glass: every blur(...) <= 16px, only floating surfaces, 0 on <List> rows", async () => {
  for (const v of [BLUR_HUD, BLUR_FLOAT, BLUR_BAR, BLUR_SCRIM]) {
    const px = Number(/^blur\((\d+)px\)$/.exec(v)?.[1]);
    expect(px).toBeGreaterThan(0);
    expect(px).toBeLessThanOrEqual(MAX_BLUR_PX);
  }
  expect(BLUR_SCRIM).toBe("blur(6px)");
  expect(BLUR_FLOAT).toBe("blur(14px)");
  expect(BLUR_BAR).toBe("blur(12px)");
  expect(BLUR_HUD).toBe("blur(16px)");
  expect(GLASS_HUD_STYLE).toEqual({ backdropFilter: "blur(16px)", glassEffect: "regular" });
  expect(GLASS_SURFACE).toBe("bg-menu/94");

  const files = await load();
  const glassRe = /backdropFilter|glassEffect|GLASS_HUD_STYLE|GLASS_SURFACE|BLUR_(?:HUD|FLOAT|BAR|SCRIM)|backdrop-blur/;
  let literalBlurs = 0;
  for (const [name, raw] of Object.entries(files)) {
    const code = stripComments(raw);
    for (const m of code.matchAll(/blur\(\s*(\d+(?:\.\d+)?)\s*(px|rem|em)?\s*\)/g)) {
      literalBlurs += 1;
      expect({ name, px: Number(m[1]) <= MAX_BLUR_PX && (m[2] ?? "px") === "px" }).toEqual({ name, px: true });
    }
    for (const body of listBodies(code)) expect({ name, glassInRow: glassRe.test(body) }).toEqual({ name, glassInRow: false });
  }
  // recipes.ts is the single place with literal radii
  expect(literalBlurs).toBe(4);
  // the message hover bar is the only glass inside the virtualized message cell, and only while it is pinned open
  const bubble = stripComments(files["components/conversation/MessageBubble.tsx"]);
  expect(count(bubble, /backdropFilter:\s*BLUR_BAR/g)).toBe(1);
  expect(bubble).toContain("style={reactOpen() ? { backdropFilter: BLUR_BAR } : undefined}");
  expect(count(bubble, /backdropFilter:\s*BLUR_FLOAT/g)).toBe(2); // the two Popovers' popups (outside the row)
  // Floating surfaces get the glass they were promised
  const need: Array<[string, string]> = [
    ["ui/Modal.tsx", "backdropStyle={{ backdropFilter: BLUR_SCRIM }}"],
    ["ui/Select.tsx", "popupStyle={{ backdropFilter: BLUR_FLOAT }}"],
    ["ui/Toast.tsx", "backdropFilter: BLUR_FLOAT"],
    ["components/conversation/ComposerBox.tsx", "backdropFilter: BLUR_BAR"],
    ["components/conversation/ThreadPanels.tsx", "backdropFilter: BLUR_BAR"],
    ["components/conversation/ConversationInfoDrawer.tsx", "backdropFilter: BLUR_BAR"],
    ["components/conversation/ImageGalleryModal.tsx", "style={GLASS_HUD_STYLE}"],
  ];
  for (const [name, needle] of need) expect({ name, has: stripComments(files[name]).includes(needle) }).toEqual({ name, has: true });
  // HUD: top counter pill, toolbar and filmstrip
  expect(count(stripComments(files["components/conversation/ImageGalleryModal.tsx"]), /style=\{GLASS_HUD_STYLE\}/g)).toBe(3);
});

test("#456 reduceMotion(): 7 Popovers, Select, Modal, Toast, Drawer, Gallery, Composer, ThreadPanels drop their motion", async () => {
  const f = await load();
  const code = (n: string) => stripComments(f[n]);
  const openers = (c: string) => count(c, /<Popover\b/g);

  for (const [name, expected] of [
    ["components/conversation/EmojiStickerPopover.tsx", 1],
    ["components/conversation/QuickTemplatesPanel.tsx", 1],
    ["components/conversation/MessageBubble.tsx", 2],
    ["components/conversation/ComposerBox.tsx", 1],
    ["components/conversation/ThreadPanels.tsx", 1],
  ] as const) {
    const c = code(name);
    const selectOpeners = count(c, /<BaseSelect\b/g);
    expect({ name, n: openers(c) }).toEqual({ name, n: expected });
    expect({ name, n: count(c, /popupStartingClass=\{reduceMotion\(\) \? undefined : POPUP_FROM\}/g) }).toEqual({ name, n: expected + selectOpeners });
    expect({ name, n: count(c, /popupEndingClass=\{reduceMotion\(\) \? undefined : POPUP_FROM\}/g) }).toEqual({ name, n: expected + selectOpeners });
    expect({ name, n: count(c, /reduceMotion\(\) \? undefined : POPUP_MOTION|\$\{reduceMotion\(\) \? "" : ` \$\{POPUP_MOTION\}`\}/g) }).toEqual({ name, n: expected });
  }
  // Select: popup motion + starting + ending, all gated
  const select = code("ui/Select.tsx");
  expect(select).toContain("POPUP");
  expect(select).toMatch(/popupClass=\{reduceMotion\(\) \? [^:]+ : `\$\{[^}]+\} transition \$\{MOTION_FAST\}`\}/);
  expect(count(select, /reduceMotion\(\) \? undefined : POPUP_FROM/g)).toBe(2);
  // Modal: dialog animation, backdrop + card transitions and the createMotion entrance
  const modal = code("ui/Modal.tsx");
  expect(modal).toContain('animation={reduceMotion() ? "none" : "fade"}');
  expect(modal).toContain("if (reduceMotion()) enter.reset();");
  expect(count(modal, /reduceMotion\(\)/g)).toBeGreaterThanOrEqual(4);
  expect(modal).toMatch(/duration:\s*150/);
  // Toast: enter reset + exit gated + 0ms unmount
  const toast = code("ui/Toast.tsx");
  expect(toast).toContain("if (leaving && !reduceMotion()) void enter.play(TOAST_EXIT);");
  expect(toast).toContain("else if (!leaving && wasLeaving) {"); // a toast that returns inside its exit replays the entrance
  expect(toast).toContain("disabled={props.leaving()}"); // N4: no retry while it leaves
  expect(toast).toContain("if (reduceMotion()) {");
  expect(toast).toMatch(/TOAST_EXIT_MS = 150/);
  // Drawer + screen
  const drawer = code("components/conversation/ConversationInfoDrawer.tsx");
  expect(drawer).toContain("if (closing && !reduceMotion()) {");
  expect(drawer).toContain("void slide.play(DRAWER_EXIT);");
  expect(drawer).toContain("} else if (!closing && wasClosing) {"); // B1: closing -> open replays DRAWER_ENTER
  expect(drawer).toContain("void slide.play(DRAWER_ENTER).then(");
  expect(drawer).toMatch(/DRAWER_ENTER[^\n]*duration:\s*150/);
  expect(drawer).toMatch(/DRAWER_EXIT[^\n]*duration:\s*150/);
  const screen = code("screens/ConversationScreen.tsx");
  expect(screen).toContain("drawerMounted");
  expect(screen).toMatch(/if \(reduceMotion\(\)\) \{\s*drawerMounted\.set\(false\);/);
  // Gallery: fade is dropped and every press-scale has its motion-reduce twin
  const gallery = code("components/conversation/ImageGalleryModal.tsx");
  expect(gallery).toContain('animation={reduceMotion() ? "none" : "fade"}');
  expect(gallery).not.toContain('animation="fade"');
  const scales = count(gallery, /active:scale-\[0\.\d+\]/g);
  expect(scales).toBeGreaterThanOrEqual(3);
  expect(count(gallery, /motion-reduce:active:scale-100/g)).toBe(scales);
  expect(gallery).not.toMatch(/delay=\{250\}/);
  // Composer + ThreadPanels use reduceMotion()
  expect(code("components/conversation/ComposerBox.tsx")).toContain("reduceMotion()");
  expect(code("components/conversation/ThreadPanels.tsx")).toContain("reduceMotion()");
  // Tooltip delay 250 -> 180
  const tip = code("ui/Tooltip.tsx");
  expect(tip).toContain("props.delay ?? 180");
  expect(tip).not.toContain("250");
});

// ---------------------------------------------------------------------------
// 2. E2E per channel (Daylight/Midnight x motion/reducedMotion)
// ---------------------------------------------------------------------------

const MOL_AREA5_RPC = "__rs_mol_area5_rpc__";
const TINY_PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;
type Channel = "zalo" | "whatsapp" | "messenger" | "email";

async function openApp(channel: Channel, cfg: { colorScheme: "light" | "dark"; reducedMotion: boolean; clock?: boolean }) {
  const sys = fakeSystem("linux");
  sys.dataDir = `/tmp/rs-mol-456-${channel}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const gap = gapModules(sys) as Record<string, Record<string, unknown>>;
  const prev = gap.process ?? {};
  const convId = 7401;
  const photos = [1, 2].map((i) => ({ id: 4000 + i, mediaType: "image", mimeType: "image/png", fileName: `p${i}.png`, remoteUrl: TINY_PNG }));
  const inbox = [
    {
      key: `conversation:${convId}`,
      kind: "group",
      conversationId: convId,
      title: `Kênh ${channel}`,
      lastMessagePreview: "[Ảnh]",
      lastMessageAt: "2026-12-18T01:00:00Z",
      unreadCount: 0,
      channels: [{ channel, messageCount: 1, unreadCount: 0 }],
      replyTargets: [{ conversationId: convId, channelAccountId: 1, channel, conversationKind: "group" }],
    },
  ];
  const timeline = [
    {
      id: convId * 10,
      conversationId: convId,
      channel,
      direction: "inbound",
      senderDisplayName: "An",
      contentType: "image",
      textContent: "2 ảnh",
      occurredAt: "2026-12-18T01:00:00Z",
      status: "received",
      attachments: photos,
    },
  ];
  const worker = (op: string, args: Record<string, unknown>): unknown => {
    switch (op) {
      case "conversations.inboxTop": return { items: inbox, total: inbox.length };
      case "conversations.inboxPage": return inbox;
      case "conversations.timeline": return { items: timeline, nextBefore: null };
      case "conversationActions.sharedMedia": return { kind: "media", items: [], total: 0, hasMore: false, nextOffset: 0 };
      case "conversations.markRead": return { changed: 1, conversationIds: [] };
      case "leads.owners": return ["Sales"];
      case "deals.page":
      case "leads.page": return { items: [], total: 0, nextCursor: null };
      case "dashboard.summary": return { total_leads: 0 };
      case "settings.currency": return "VND";
      case "settings.tray": return { close_to_tray: true, start_minimized: false };
      case "googleMapsMore.countryStatus": return { country_code: "VN", state: "not_loaded", record_count: 0 };
      case "categories.list":
      case "leads.byIds":
      case "templates.folders":
      case "campaigns.unifiedCampaigns":
      case "ai.proposals":
      case "facebook.accounts":
      case "googleMaps.listJobs":
      case "conversationNetwork.whatsappAccounts":
      case "zalo.accounts":
      case "conversations.directChatAccounts":
      case "conversationActions.quickTemplates":
      case "conversationActions.pinnedMessages":
      case "conversationNetwork.groupMembers":
      case "categories.forLead": return [];
      default: return args && null;
    }
  };
  const engine = async (op: string): Promise<unknown> => {
    if (op === "license.status" || op === "license.refresh") {
      return {
        configured: false, verified: false,
        hardware: { hardware_id: "HWID-456", hostname: "test", os_info: "linux" },
        user: null, verification: { allowed: true, reason: "unconfigured" }, devices: [], active_payment: null, polling: false,
      };
    }
    return null;
  };
  const modules: Record<string, Record<string, unknown>> = {
    ...gap,
    process: {
      ...prev,
      "default.dataDir": sys.dataDir,
      "default.platform": "linux",
      "default.run": async (program: string, args: string[]) => {
        if (program === MOL_AREA5_RPC) {
          const req = JSON.parse(args[0] ?? "{}") as { bus: "worker" | "engine" | "event"; op: string; args: Record<string, unknown> };
          const value = req.bus === "worker" ? worker(req.op, req.args ?? {}) : req.bus === "engine" ? await engine(req.op) : [];
          return { code: 0, signal: null, stdout: JSON.stringify({ ok: true, value: value === undefined ? null : value }), stderr: "" };
        }
        const orig = prev["default.run"] as ((p: string, a: string[], o?: unknown) => Promise<unknown>) | undefined;
        return orig ? orig(program, args) : { code: 0, signal: null, stdout: "", stderr: "" };
      },
    },
  };
  const app = await open("./harness/MolArea5App.tsx", {
    modules,
    colorScheme: cfg.colorScheme,
    reducedMotion: cfg.reducedMotion,
    platform: "linux",
    ...(cfg.clock ? { clock: {} } : {}),
  } as OpenOptions);
  await app.setViewport(1280, 820);
  await app.waitFor("id:inbox-list", { timeout: 10_000 });
  await app.press(`id:inbox-conversation:${convId}`);
  await app.waitFor("id:msg-img-4001", { timeout: 6000 });
  return app;
}

for (const channel of ["zalo", "whatsapp", "messenger", "email"] as const) {
  for (const cfg of [
    { label: "light/motion", colorScheme: "light" as const, reducedMotion: false },
    { label: "dark/reducedMotion", colorScheme: "dark" as const, reducedMotion: true },
  ]) {
    test(`#456 E2E ${channel} (${cfg.label}): popovers, info drawer (150ms exit) and lightbox open and close cleanly`, async () => {
      const app = await openApp(channel, cfg);

      // Emoji popover (anchored `<Popover>`): opens, Escape closes
      await app.press("id:composer-emoji-btn");
      await app.waitFor("id:emoji-sticker-popover", { timeout: 4000 });
      await app.keyboard.press("escape");
      await app.waitFor("id:emoji-sticker-popover", { state: "gone", timeout: 4000 });

      // Quick-templates popover
      await app.press("id:composer-templates-btn");
      await app.waitFor("id:quick-template-popover", { timeout: 4000 });
      await app.keyboard.press("escape");
      await app.waitFor("id:quick-template-popover", { state: "gone", timeout: 4000 });

      // Info drawer: enters, shows its glass header, leaves after <= 200ms (0ms under reduced motion)
      await app.press("id:conv-info-drawer-toggle");
      await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
      await app.waitFor("id:conv-info-drawer-header", { timeout: 4000 });
      await app.press("id:conv-info-drawer-close");
      await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });
      // and it opens again (the exit timer must not leave it stuck unmounted)
      await app.press("id:conv-info-drawer-toggle");
      await app.waitFor("id:conv-info-drawer", { timeout: 4000 });
      await app.press("id:conv-info-drawer-close");
      await app.waitFor("id:conv-info-drawer", { state: "gone", timeout: 4000 });

      // Lightbox: HUD glass + filmstrip, Escape closes (fade is dropped under reduced motion)
      await app.press("id:msg-img-4001");
      await app.waitFor("id:image-gallery-modal", { timeout: 4000 });
      await app.waitFor("id:gallery-toolbar", { timeout: 4000 });
      await app.waitFor("id:gallery-filmstrip", { timeout: 4000 });
      await app.keyboard.press("escape");
      await app.waitFor("id:image-gallery-modal", { state: "gone", timeout: 4000 });
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Rapid re-open inside the 150ms exit window (RS #456 B1/N3), manual clock, 4 channels x motion/reducedMotion
// ---------------------------------------------------------------------------

const DRAWER = "id:conv-info-drawer";

function drawerOpacity(app: Awaited<ReturnType<typeof openApp>>): number {
  const st = app.viewStyle(DRAWER);
  expect(st).not.toBe(null);
  return st?.effectiveOpacity ?? -1;
}

/** The drawer's motion phase: "leaving" from the start of its exit until an entrance has finished (`accessibilityValue`). */
function drawerPhase(app: Awaited<ReturnType<typeof openApp>>): string | null | undefined {
  return app.accessibility(DRAWER)?.value;
}

for (const channel of ["zalo", "whatsapp", "messenger", "email"] as const) {
  for (const reducedMotion of [false, true]) {
    test(`#456 B1 ${channel} (${reducedMotion ? "reducedMotion" : "motion"}): re-opening the info drawer inside its 150ms exit never leaves it invisible`, async () => {
      const app = await openApp(channel, { colorScheme: "light", reducedMotion, clock: true });
      const clock = app.clock;
      expect(clock).not.toBe(null);
      if (clock === null) return;
      clock.pause(); // only `runFor` moves time from here on, so the 150ms window is exact

      await app.press("id:conv-info-drawer-toggle");
      await app.waitFor(DRAWER, { timeout: 4000 });
      await clock.runFor(400);
      expect(drawerOpacity(app)).toBe(1);
      expect(drawerPhase(app)).toBe("shown");

      // (a) close with Escape, then toggle again 50ms later (inside the 150ms exit)
      await app.keyboard.press("escape");
      await clock.runFor(50);
      if (!reducedMotion) expect(app.shows(DRAWER)).toBe(true); // still lingering for its 150ms exit
      await app.press("id:conv-info-drawer-toggle");
      await clock.runFor(400);
      expect(app.shows(DRAWER)).toBe(true);
      expect(drawerOpacity(app)).toBe(1);
      expect(drawerPhase(app)).toBe("shown"); // B1: the entrance replayed and finished, not stuck on the exit frame (opacity 0)

      // (b) double toggle (close + open back to back)
      await app.press("id:conv-info-drawer-toggle");
      await app.press("id:conv-info-drawer-toggle");
      await clock.runFor(400);
      expect(app.shows(DRAWER)).toBe(true);
      expect(drawerOpacity(app)).toBe(1);
      expect(drawerPhase(app)).toBe("shown");

      // (c) a plain close still unmounts within the 150ms window (0ms under reduced motion)
      await app.press("id:conv-info-drawer-close");
      await clock.runFor(reducedMotion ? 0 : 200);
      expect(app.shows(DRAWER)).toBe(false);

      // (d) and it opens again after a full close
      await app.press("id:conv-info-drawer-toggle");
      await clock.runFor(400);
      expect(app.shows(DRAWER)).toBe(true);
      expect(drawerOpacity(app)).toBe(1);
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Modal, Select and Toast at the 150ms mark (UI kit harness, manual clock)
// ---------------------------------------------------------------------------

for (const reducedMotion of [false, true]) {
  test(`#456 N3 (${reducedMotion ? "reducedMotion" : "motion"}): Modal, Select and Toast settle inside 150ms, survive a rapid re-open, and Toast retry is blocked while it leaves`, async () => {
    const app = await open("./ui/MotionGuardHarness.tsx", {
      platform: "linux",
      colorScheme: "dark",
      reducedMotion,
      width: 1120,
      height: 760,
      clock: {},
    } as OpenOptions);
    const clock = app.clock;
    expect(clock).not.toBe(null);
    if (clock === null) return;
    clock.pause();

    // Modal: open, Escape, open again inside the exit, still fully shown after settling
    await app.press("id:open-modal-btn");
    await app.waitFor("id:demo-modal-body");
    await clock.runFor(150);
    expect(app.viewStyle("id:demo-modal")?.effectiveOpacity).toBe(1);
    await app.keyboard.press("escape");
    await clock.runFor(40);
    await app.press("id:open-modal-btn");
    await clock.runFor(400);
    expect(app.shows("id:demo-modal-body")).toBe(true);
    expect(app.viewStyle("id:demo-modal")?.effectiveOpacity).toBe(1);
    await app.keyboard.press("escape");
    await clock.runFor(reducedMotion ? 0 : 200);
    expect(app.shows("id:demo-modal-body")).toBe(false);

    // Select: open, Escape, re-open inside the exit, then an item can still be chosen
    await app.press("id:demo-select-trigger");
    await app.waitFor("id:demo-select-item-b");
    await clock.runFor(150);
    await app.keyboard.press("escape");
    await clock.runFor(40);
    await app.press("id:demo-select-trigger");
    await clock.runFor(400);
    expect(app.shows("id:demo-select-item-b")).toBe(true);
    await app.press("id:demo-select-item-b");
    await clock.runFor(reducedMotion ? 0 : 200);
    expect(app.shows("id:demo-select-item-b")).toBe(false);
    await app.waitFor("text:select:b");

    // Toast: retry works while it is up ...
    await app.press("id:fire-toast-btn");
    await app.waitFor("id:toast-card");
    await clock.runFor(150);
    expect(app.viewStyle("id:toast-card")?.effectiveOpacity).toBe(1);

    // ... a replacement toast during the exit of the old one is fully visible (not left faded) ...
    await app.press("id:fire-toast-btn");
    await clock.runFor(400);
    expect(app.shows("id:toast-card")).toBe(true);
    expect(app.viewStyle("id:toast-card")?.effectiveOpacity).toBe(1);

    // ... and a retry press while the card is leaving does nothing (N4)
    await clock.runFor(7600 + 50); // the toast's own 8s timer fires at 8000ms after the second press: 50ms into its exit
    if (!reducedMotion) {
      expect(app.shows("id:toast-card")).toBe(true);
      await expect(app.press("id:toast-retry")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
      expect(app.shows("text:toastRetry:0")).toBe(true);
    }
    await clock.runFor(300);
    expect(app.shows("id:toast-card")).toBe(false);
    expect(app.shows("text:toastRetry:0")).toBe(true);
  });
}

// ---------------------------------------------------------------------------
// 5. Contrast: ink-tertiary on every frosted surface, worst case, stays >= 4.5:1 (RS #456 N5)
// ---------------------------------------------------------------------------

import themeUrl from "./theme.json?url";

type Rgb = [number, number, number];
const hexRgba = (h: string): { c: Rgb; a: number } => {
  const x = h.replace("#", "");
  const n = (i: number) => parseInt(x.slice(i, i + 2), 16);
  return { c: [n(0), n(2), n(4)], a: x.length === 8 ? n(6) / 255 : 1 };
};
const over = (fg: Rgb, a: number, bg: Rgb): Rgb => [0, 1, 2].map((i) => fg[i] * a + bg[i] * (1 - a)) as Rgb;
const luminance = (c: Rgb) => {
  const f = (v: number) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : Math.pow((v / 255 + 0.055) / 1.055, 2.4));
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
};
const ratio = (a: Rgb, b: Rgb) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

test("#456 N5 contrast: ink-tertiary / ink-secondary >= 4.5:1 on every glass surface over pure black and pure white", async () => {
  const theme = (await (await fetch(themeUrl)).json()) as { cssVars: Record<"light" | "dark", Record<string, string>> };
  const GLASS: Array<[string, number]> = [["menu", 0.94], ["panel", 0.94], ["inset", 0.94], ["composer", 0.94]];
  // every `bg-<surface>/<NN>` glass class in the touched sources uses exactly this opacity
  const files = await load();
  for (const [name, raw] of Object.entries(files)) {
    // no glass surface keeps the old 85-88% opacity that measured 4.3:1
    expect({ name, old: /bg-(menu|panel|inset|composer)\/(88|85)\b/.test(stripComments(raw)) }).toEqual({ name, old: false });
  }
  expect(GLASS_SURFACE).toBe("bg-menu/94");
  let worst = 99;
  for (const mode of ["light", "dark"] as const) {
    for (const [surface, alpha] of GLASS) {
      for (const back of [[0, 0, 0], [255, 255, 255]] as Rgb[]) {
        const s = hexRgba(theme.cssVars[mode][surface]);
        const base = over(s.c, alpha, back);
        for (const tok of ["ink-tertiary", "ink-secondary", "ink"]) {
          const t = hexRgba(theme.cssVars[mode][tok]);
          const r = ratio(over(t.c, t.a, base), base);
          worst = Math.min(worst, r);
          expect({ mode, surface, tok, ok: r >= 4.5 }).toEqual({ mode, surface, tok, ok: true });
        }
      }
    }
  }
  expect(worst).toBeGreaterThanOrEqual(4.5);
});
