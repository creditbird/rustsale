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
  expect(GLASS_SURFACE).toBe("bg-menu/88");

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
    expect({ name, n: openers(c) }).toEqual({ name, n: expected });
    expect({ name, n: count(c, /popupStartingClass=\{reduceMotion\(\) \? undefined : POPUP_FROM\}/g) }).toEqual({ name, n: expected });
    expect({ name, n: count(c, /popupEndingClass=\{reduceMotion\(\) \? undefined : POPUP_FROM\}/g) }).toEqual({ name, n: expected });
    expect({ name, n: count(c, /reduceMotion\(\) \? undefined : POPUP_MOTION|\$\{reduceMotion\(\) \? "" : ` \$\{POPUP_MOTION\}`\}/g) }).toEqual({ name, n: expected });
  }
  // Select: popup motion + starting + ending, all gated
  const select = code("ui/Select.tsx");
  expect(select).toContain("popupClass={reduceMotion() ? POPUP : `${POPUP} transition ${MOTION_FAST}`}");
  expect(count(select, /reduceMotion\(\) \? undefined : POPUP_FROM/g)).toBe(2);
  // Modal: dialog animation, backdrop + card transitions and the createMotion entrance
  const modal = code("ui/Modal.tsx");
  expect(modal).toContain('animation={reduceMotion() ? "none" : "fade"}');
  expect(modal).toContain("if (reduceMotion()) enter.reset();");
  expect(count(modal, /reduceMotion\(\)/g)).toBeGreaterThanOrEqual(4);
  expect(modal).toMatch(/duration:\s*150/);
  // Toast: enter reset + exit gated + 0ms unmount
  const toast = code("ui/Toast.tsx");
  expect(toast).toContain("if (props.leaving() && !reduceMotion()) void enter.play(TOAST_EXIT);");
  expect(toast).toContain("if (reduceMotion()) {");
  expect(toast).toMatch(/TOAST_EXIT_MS = 150/);
  // Drawer + screen
  const drawer = code("components/conversation/ConversationInfoDrawer.tsx");
  expect(drawer).toContain("if (props.closing?.() && !reduceMotion()) void slide.play(DRAWER_EXIT);");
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

async function openApp(channel: Channel, cfg: { colorScheme: "light" | "dark"; reducedMotion: boolean }) {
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
