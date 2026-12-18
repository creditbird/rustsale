// RS #454 Track 5: ticking "Âm thanh" must make a sound, exactly once. Three layers:
//   A. `createNotificationSound` alone, on a stand-in `Sound` (every branch, the single load, the single beep);
//   B. the two call sites (the "Gửi thử" button and an incoming message on all 4 channels) on stand-in system calls;
//   C. the real `Sound` of the headless engine (`app.audio()`), through the real Settings screen: the bundled WAV decodes
//      and `play` is asked for exactly once; sound off asks for none.
// What no test here hears: the speaker (headless engines record the calls, they do not play).
import { expect, open, test } from "nsh/test";
import { fakeSystem, gapModules } from "./gapFakes";
import { eventually } from "./testing";
import { testNotification } from "./stores/gapShims";
import { createNotificationSound, type ShownNote, type SoundBackend } from "./stores/notificationSound";
import {
  applyNotifications,
  applyTray,
  rememberConversationMute,
  resetShellSettings,
} from "./stores/shellSettings";
import { startShellDesktop, type ShellDesktopDeps } from "./stores/shellDesktop";

const NOTE = { id: "n1", title: "T", body: "B" };

interface Rig {
  backend: SoundBackend;
  stats: { availableCalls: number; loads: number; plays: number; disposed: number };
  shown: ShownNote[];
  show(note: ShownNote): Promise<boolean>;
  order: string[];
}

function rig(opts: { available?: boolean; loadFails?: boolean; shown?: boolean; playThrows?: boolean } = {}): Rig {
  const stats = { availableCalls: 0, loads: 0, plays: 0, disposed: 0 };
  const shown: ShownNote[] = [];
  const order: string[] = [];
  const backend: SoundBackend = {
    src: "asset/notification.wav",
    available: async () => { stats.availableCalls += 1; await Promise.resolve(); return opts.available ?? true; },
    load: async () => {
      stats.loads += 1;
      await Promise.resolve();
      if (opts.loadFails) throw Object.assign(new Error("decode"), { code: "decode" });
      return {
        play: () => { order.push("play"); if (opts.playThrows) throw new Error("speaker gone"); stats.plays += 1; },
        dispose: () => { stats.disposed += 1; },
      };
    },
  };
  return { backend, stats, shown, order, show: async (n) => { order.push("show"); shown.push(n); return opts.shown ?? true; } };
}

// ───────────────────────────── A. the helper ─────────────────────────────

test("A1 sound on: a silent notification + the chime once, after the show (one beep, never two)", async () => {
  const r = rig();
  const s = createNotificationSound(r.backend);
  expect(await s.present(r.show, NOTE, true)).toBe(true);
  expect(r.shown).toEqual([{ ...NOTE, silent: true }]);
  expect(r.shown[0]?.sound).toBeUndefined();
  expect(r.stats.plays).toBe(1);
  expect(r.order).toEqual(["show", "play"]);
});

test("A2 sound off: silent, nothing loaded, nothing played", async () => {
  const r = rig();
  const s = createNotificationSound(r.backend);
  await s.present(r.show, NOTE, false);
  expect(r.shown).toEqual([{ ...NOTE, silent: true }]);
  expect(r.stats).toEqual({ availableCalls: 0, loads: 0, plays: 0, disposed: 0 });
});

test("A3 Sound unavailable: the system plays the bundled file (silent false + sound), the app plays nothing", async () => {
  const r = rig({ available: false });
  const s = createNotificationSound(r.backend);
  await s.present(r.show, NOTE, true);
  expect(r.shown).toEqual([{ ...NOTE, silent: false, sound: "asset/notification.wav" }]);
  expect(r.stats.loads).toBe(0);
  expect(r.stats.plays).toBe(0);
});

test("A4 a failed load falls back the same way, and is not retried for every message", async () => {
  const r = rig({ loadFails: true });
  const s = createNotificationSound(r.backend);
  await s.present(r.show, NOTE, true);
  await s.present(r.show, NOTE, true);
  expect(r.shown.map((n) => [n.silent, n.sound])).toEqual([[false, "asset/notification.wav"], [false, "asset/notification.wav"]]);
  expect(r.stats.loads).toBe(1);
  expect(r.stats.plays).toBe(0);
});

test("A5 a notification the system refused (show false) is not played", async () => {
  const r = rig({ shown: false });
  const s = createNotificationSound(r.backend);
  expect(await s.present(r.show, NOTE, true)).toBe(false);
  expect(r.stats.plays).toBe(0);
});

test("A6 a burst loads the chime once and plays it once per notification", async () => {
  const r = rig();
  const s = createNotificationSound(r.backend);
  await Promise.all([s.preload(), s.present(r.show, NOTE, true), s.present(r.show, NOTE, true), s.present(r.show, NOTE, true)]);
  await s.present(r.show, NOTE, true);
  expect(r.stats.availableCalls).toBe(1);
  expect(r.stats.loads).toBe(1);
  expect(r.stats.plays).toBe(4);
});

test("A7 a play that throws never fails the notification; dispose frees the chime and the next one loads again", async () => {
  const r = rig({ playThrows: true });
  const s = createNotificationSound(r.backend);
  expect(await s.present(r.show, NOTE, true)).toBe(true);
  s.dispose();
  await eventually(async () => r.stats.disposed === 1);
  await s.present(r.show, NOTE, true);
  expect(r.stats.loads).toBe(2);
  s.dispose();
  s.dispose(); // idempotent
  await eventually(async () => r.stats.disposed === 2);
});

// ───────────────────────────── B. the two call sites ─────────────────────────────

test("B1 'Gửi thử': sound on -> silent + one play; sound off -> silent, no play; a refused show -> error and no play", async () => {
  const on = fakeSystem();
  await testNotification({ sound_enabled: true, privacy_mode: false }, on.deps);
  expect(on.notes).toHaveLength(1);
  expect(on.notes[0]?.silent).toBe(true);
  expect(on.plays).toBe(1);

  const off = fakeSystem();
  await testNotification({ sound_enabled: false, privacy_mode: false }, off.deps);
  expect(off.notes[0]?.silent).toBe(true);
  expect(off.plays).toBe(0);
  expect(off.loads).toBe(0);

  const dropped = fakeSystem();
  dropped.shown = false;
  await expect(testNotification({ sound_enabled: true, privacy_mode: false }, dropped.deps)).rejects.toMatchObject({ code: "unavailable" });
  expect(dropped.plays).toBe(0);

  const denied = fakeSystem();
  denied.permission = "denied";
  await expect(testNotification({ sound_enabled: true, privacy_mode: false }, denied.deps)).rejects.toMatchObject({ code: "unavailable" });
  expect(denied.notes).toHaveLength(0);
  expect(denied.plays).toBe(0);
});

test("B2 'Gửi thử' without a working Sound: the system plays the bundled file, once", async () => {
  const noSound = fakeSystem();
  noSound.soundAvailable = false;
  await testNotification({ sound_enabled: true, privacy_mode: false }, noSound.deps);
  expect(noSound.notes[0]).toMatchObject({ silent: false, sound: "fake/notification.wav" });
  expect(noSound.plays).toBe(0);

  const broken = fakeSystem();
  broken.soundLoadFails = true;
  await testNotification({ sound_enabled: true, privacy_mode: false }, broken.deps);
  expect(broken.notes[0]).toMatchObject({ silent: false, sound: "fake/notification.wav" });
  expect(broken.plays).toBe(0);
});

interface ShellRig {
  deps: ShellDesktopDeps;
  notes: ShownNote[];
  stats: { loads: number; plays: number };
  emit(payload: unknown): void;
  clock: { t: number };
}

function shellRig(over: { available?: boolean } = {}): ShellRig {
  const notes: ShownNote[] = [];
  const stats = { loads: 0, plays: 0 };
  const listeners = new Set<(name: string, payload: unknown) => void>();
  const clock = { t: 1_000_000 };
  const deps: ShellDesktopDeps = {
    desktopAvailable: false,
    win: null,
    tray: { set: () => undefined },
    app: { quit: () => undefined, setQuitMode: () => undefined, on: () => () => undefined },
    notifications: { requestPermission: async () => "granted", show: async (n) => { notes.push(n); return true; } },
    sound: createNotificationSound({
      src: "fake/notification.wav",
      available: async () => over.available ?? true,
      load: async () => { stats.loads += 1; return { play: () => { stats.plays += 1; } }; },
    }),
    icon: "tray-icon.png",
    settings: {
      tray: async () => ({}),
      notifications: async () => ({}),
      setDoNotDisturb: async () => ({}),
    },
    isWindowFocused: () => false,
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    ready: async () => undefined,
    now: () => clock.t,
  };
  return { deps, notes, stats, clock, emit: (p) => { for (const l of [...listeners]) l("conversation-message-delta", p); } };
}

const inbound = (conversationId: number, channel: string) => ({
  conversationId,
  channel,
  message: { direction: "inbound", senderName: "An", textContent: "Chào shop", contentType: "text" },
});

const CHANNELS = ["zalo", "whatsapp", "messenger", "email"];

test("B3 incoming message on the 4 channels: silent notification + exactly one play each; chime preloaded once", async () => {
  resetShellSettings();
  applyNotifications({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false });
  applyTray({ close_to_tray: true, dnd_enabled: false });
  const r = shellRig();
  const stop = startShellDesktop(r.deps);
  await eventually(async () => r.stats.loads === 1); // preload at start, before any message
  for (const [i, channel] of CHANNELS.entries()) {
    r.emit(inbound(100 + i, channel));
    await eventually(async () => r.notes.length === i + 1);
    await eventually(async () => r.stats.plays === i + 1);
    expect(r.notes[i]?.silent).toBe(true);
    expect(r.notes[i]?.sound).toBeUndefined();
  }
  expect(r.stats.loads).toBe(1);
  expect(r.stats.plays).toBe(4);
  stop();
  resetShellSettings();
});

test("B4 sound off, DND, a muted conversation, a muted group: 0 play (and 0 notification where it never showed)", async () => {
  resetShellSettings();
  applyNotifications({ enabled: true, sound_enabled: false, privacy_mode: false, mute_groups: false });
  applyTray({ close_to_tray: true, dnd_enabled: false });
  const r = shellRig();
  const stop = startShellDesktop(r.deps);
  await eventually(async () => true);

  // sound off: shown, silent, never played (the chime is not even loaded)
  r.emit(inbound(1, "zalo"));
  await eventually(async () => r.notes.length === 1);
  expect(r.notes[0]?.silent).toBe(true);
  expect(r.stats).toEqual({ loads: 0, plays: 0 });

  // sound on again
  applyNotifications({ sound_enabled: true });
  // a muted conversation: nothing
  rememberConversationMute(2, true, null);
  r.clock.t += 10_000;
  for (const channel of CHANNELS) r.emit(inbound(2, channel));
  // DND: nothing
  applyTray({ dnd_enabled: true });
  r.clock.t += 10_000;
  for (const [i, channel] of CHANNELS.entries()) r.emit(inbound(30 + i, channel));
  await eventually(async () => true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(r.notes).toHaveLength(1);
  expect(r.stats.plays).toBe(0);

  // DND off, group muting on: a direct chat plays once, a group does not
  applyTray({ dnd_enabled: false });
  applyNotifications({ mute_groups: true });
  r.clock.t += 10_000;
  r.emit({ ...inbound(40, "zalo"), kind: "group", title: "Nhóm A" });
  r.emit(inbound(41, "zalo"));
  await eventually(async () => r.notes.length === 2);
  await eventually(async () => r.stats.plays === 1);
  expect(r.notes[1]?.id).toBe("rustsale-conv-41");
  await new Promise((resolve) => setTimeout(resolve, 200));
  expect(r.notes).toHaveLength(2);
  expect(r.stats.plays).toBe(1);
  stop();
  resetShellSettings();
});

test("B5 incoming message without a working Sound: the system plays the file once (silent false + sound), the app plays nothing", async () => {
  resetShellSettings();
  applyNotifications({ enabled: true, sound_enabled: true, privacy_mode: false, mute_groups: false });
  const r = shellRig({ available: false });
  const stop = startShellDesktop(r.deps);
  r.emit(inbound(5, "email"));
  await eventually(async () => r.notes.length === 1);
  expect(r.notes[0]).toMatchObject({ silent: false, sound: "fake/notification.wav" });
  expect(r.stats).toEqual({ loads: 0, plays: 0 });
  stop();
  resetShellSettings();
});

// ───────────────────────────── C. the real `Sound` of the headless engine ─────────────────────────────

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));
const audio = (app: App, command: string) => app.audio().filter((c) => c.command === command);

async function settingsApp(extraNsh: Record<string, () => Promise<unknown>> = {}) {
  const sys = fakeSystem();
  const base = gapModules(sys);
  const modules: typeof base = { ...base, nsh: { ...(base.nsh ?? {}), ...extraNsh } };
  const app = await open("./harness/MolShellApp.tsx", { width: 1280, height: 800, modules });
  await app.waitFor("id:sidebar");
  await app.waitUntil(() => has(app, "wired "));
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-notif-sound");
  return { app, sys };
}

test("C1 real Sound: 'Gửi thử' with sound on decodes the bundled WAV once and plays it exactly once; the system notification is silent", async () => {
  const { app, sys } = await settingsApp();
  await app.press("id:settings-test-notify");
  await app.waitUntil(() => sys.notes.length === 1);
  await app.waitUntil(() => audio(app, "play").length === 1);
  expect(sys.notes[0]?.silent).toBe(true);
  expect(sys.notes[0]?.sound).toBeUndefined();
  expect(audio(app, "load").every((c) => c.src.includes("notification"))).toBe(true);
  expect(audio(app, "play")).toHaveLength(1);
  // a second press: still one load (a loaded source is shared and kept), a second play
  await app.press("id:settings-test-notify");
  await app.waitUntil(() => sys.notes.length === 2);
  await app.waitUntil(() => audio(app, "play").length === 2);
  expect(new Set(audio(app, "load").map((c) => c.src)).size).toBe(1);
});

test("C2 real Sound: sound off -> a silent notification and no play at all", async () => {
  const { app, sys } = await settingsApp();
  await app.press("id:settings-notif-sound");
  await app.waitUntil(() => app.texts().length > 0);
  await app.press("id:settings-test-notify");
  await app.waitUntil(() => sys.notes.length === 1);
  expect(sys.notes[0]?.silent).toBe(true);
  expect(audio(app, "play")).toHaveLength(0);
});

test("C3 real Notifications fallback: where Sound is not available the notification carries the WAV and is not silent", async () => {
  const { app, sys } = await settingsApp({ "Sound.available": async () => false });
  await app.press("id:settings-test-notify");
  await app.waitUntil(() => sys.notes.length === 1);
  expect(sys.notes[0]?.silent).toBe(false);
  expect(typeof sys.notes[0]?.sound).toBe("string");
  expect(String(sys.notes[0]?.sound)).toContain("notification");
  expect(audio(app, "play")).toHaveLength(0);
});
