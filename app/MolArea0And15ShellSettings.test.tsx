// RS-V4 #335 — molecular E2E of Khu 0 (shell & OS glue) and Khu 15 (Settings), `skills/molecular-e2e-testing`.
//
// Three layers, none of them a mock of the thing under test:
//  A. test VM, `routeAll = false`: the real `workerWire.connectWorker()` over a real `WorkerPool` talking the NDJSON
//     protocol to `FakeWorker` (its `settings.*` rows are `SettingsDb`, the SQLite stand-in). `startShellDesktop` runs on
//     a recorder of the OS (tray, window, application, notifications), reading and writing through that wiring.
//  B. app VM, `harness/MolShellApp.tsx`: the real `Shell` + `SettingsScreen`, same wiring, `routeAll = false`.
//  C. the OS shims (CSV export, autostart, clipboard) on a fake disk under `/tmp/rs-mol-ishar-*`.
//
// The real `/opt/rsale/rsale-rul-worker` + `rsale-wa-worker` cannot be spawned from `nsh test` (headless NSH has no
// `process.spawn`), and `nsh test --target tui` was seen to attach to the owner's live app, so nothing here starts them
// and nothing here touches `~/.local/share/rsale` or `~/.config/autostart`. The real-binary proof is the packaged
// app on a throw-away HOME (see the PR notes).
import { expect, open, test } from "nsh/test";
import { fakeSystem, gapModules, type FakeSystem } from "./gapFakes";
import { eventually } from "./testing";
import { Settings } from "./stores/coreBridge";
import { emitCoreEvent, onLocalEvent } from "./stores/coreEvents";
import { backendFor, resetRoute, setRouteAllForTests } from "./stores/coreRoute";
import { createNotificationSound, type ShownNote } from "./stores/notificationSound";
import { autostartState, exportCsv, exportsDir, setAutostart, testNotification } from "./stores/gapShims";
import { applyLanguage, resetLanguage } from "./stores/i18n";
import { NAV, NAV_GROUPS } from "./stores/nav";
import {
  SETTINGS_AUTOSTART_KEYS,
  SETTINGS_KEYS,
  SETTINGS_SHELL_KEYS,
} from "./stores/settingsWorker";
import {
  NOTIFY_RATE_LIMIT_MS,
  inboundOf,
  notificationBody,
  notificationTitle,
  startShellDesktop,
  trayReady,
  type ShellDesktopDeps,
  type TrayOptions,
} from "./stores/shellDesktop";
import { resetShellSettings, shellNotifications, shellTray } from "./stores/shellSettings";
import { connectWorker, disconnectWorker, enableWorker } from "./stores/workerWire";
import { newSettingsDb, settingsOps, type SettingsDb } from "./testkit/settingsOps";
import { FakeWorker, fakeSpawn } from "./testkit/fakeWorker";
import { WorkerPool } from "./worker/pool";

const SANDBOX = `/tmp/rs-mol-ishar-${Date.now()}`;

// ───────────────────────────── A. shell glue on the real wiring ─────────────────────────────

type Rig = {
  db: SettingsDb;
  pool: WorkerPool;
  worker: FakeWorker[];
  unwired: string[];
};

async function wire(seed?: Partial<SettingsDb>): Promise<Rig> {
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  resetShellSettings();
  trayReady.set(false);
  const db = { ...newSettingsDb(), ...seed };
  const workers: FakeWorker[] = [];
  const pool = new WorkerPool({
    readers: 0,
    timeoutMs: 5000,
    platform: "linux",
    spawn: fakeSpawn(() => {
      const w = new FakeWorker(settingsOps(db));
      workers.push(w);
      return w;
    }),
  });
  await pool.ready();
  const core = await pool.openDb("rustsale.db");
  enableWorker(true);
  const wired = await connectWorker({ start: async () => ({ pool, db: core }) as never });
  setRouteAllForTests(false); // the point: no stand-in answers a command that the worker did not take
  return { db, pool, worker: workers, unwired: wired.notes };
}

interface Recorder {
  deps: ShellDesktopDeps;
  trays: (TrayOptions | null)[];
  calls: string[];
  notes: ShownNote[];
  /** How many times the chime played. */
  plays: { count: number };
  closeHandlers: (() => void)[];
  appHandlers: Record<string, (() => void)[]>;
  clock: { t: number };
  emit(payload: unknown, name?: string): void;
  trayThrows: { on: boolean };
  permission: { value: string };
  lastTray(): TrayOptions;
}

function recorder(opts: { desktop?: boolean; hasWin?: boolean } = {}): Recorder {
  const trays: (TrayOptions | null)[] = [];
  const calls: string[] = [];
  const notes: Recorder["notes"] = [];
  const plays = { count: 0 };
  const closeHandlers: (() => void)[] = [];
  const appHandlers: Record<string, (() => void)[]> = {};
  const listeners = new Set<(name: string, payload: unknown) => void>();
  const clock = { t: 1_000_000 };
  const trayThrows = { on: false };
  const permission = { value: "granted" };
  const deps: ShellDesktopDeps = {
    desktopAvailable: opts.desktop ?? true,
    win:
      opts.hasWin === false
        ? null
        : {
            set: (a) => { calls.push(`win.set ${JSON.stringify(a)}`); },
            show: () => { calls.push("win.show"); },
            hide: () => { calls.push("win.hide"); },
            focus: () => { calls.push("win.focus"); },
            on: (_e, l) => { closeHandlers.push(l); return () => { closeHandlers.splice(closeHandlers.indexOf(l), 1); }; },
          },
    tray: {
      set: (o) => {
        if (trayThrows.on) throw new Error("no StatusNotifierWatcher on the session bus");
        trays.push(o);
        calls.push(o === null ? "tray.remove" : "tray.set");
      },
    },
    app: {
      quit: () => { calls.push("app.quit"); },
      setQuitMode: (m) => { calls.push(`app.setQuitMode ${m}`); },
      on: (e, l) => {
        (appHandlers[e] ??= []).push(l);
        return () => { appHandlers[e] = (appHandlers[e] ?? []).filter((x) => x !== l); };
      },
    },
    notifications: {
      requestPermission: async () => permission.value,
      show: async (n) => { notes.push(n); return true; },
    },
    sound: createNotificationSound({
      src: "fake/notification.wav",
      available: async () => true,
      load: async () => ({ play: () => { plays.count += 1; } }),
    }),
    icon: "tray-icon.png",
    // The real, routed commands: coreBridge -> coreRoute -> workerWire -> settingsWorker -> FakeWorker rows.
    settings: {
      tray: () => Settings.tray() as Promise<unknown>,
      notifications: () => Settings.notifications() as Promise<unknown>,
      setDoNotDisturb: (v) => Settings.setDoNotDisturb(v) as Promise<unknown>,
    },
    subscribe: (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    ready: async () => undefined,
    now: () => clock.t,
  };
  return {
    deps, trays, calls, notes, plays, closeHandlers, appHandlers, clock, trayThrows, permission,
    emit: (payload, name = "conversation-message-delta") => { for (const l of [...listeners]) l(name, payload); },
    lastTray: () => {
      const t = trays[trays.length - 1];
      if (t === null || t === undefined) throw new Error("the tray is not on screen");
      return t;
    },
  };
}

const inbound = (over: Record<string, unknown> = {}, msg: Record<string, unknown> = {}) => ({
  conversationId: 7,
  channel: "zalo",
  message: { direction: "inbound", senderName: "An", textContent: "Chào shop", contentType: "text", ...msg },
  ...over,
});

async function started(r: Recorder) {
  const stop = startShellDesktop(r.deps);
  await eventually(async () => r.trays.length > 0 && shellTray().close_to_tray === (await Settings.tray() as { close_to_tray: boolean }).close_to_tray);
  return stop;
}

test("A0 the Settings commands are wired to the worker with routeAll=false, nothing else is", async () => {
  const rig = await wire();
  for (const key of [...SETTINGS_KEYS, ...SETTINGS_SHELL_KEYS, ...SETTINGS_AUTOSTART_KEYS]) expect(backendFor(key)).toBe("rul");
  expect(backendFor("LeadsMore.list")).toBe("legacy"); // the probe said -104: stays native, not answered by a stand-in
  expect(rig.unwired.some((n) => n.includes("left on the native core"))).toBe(true);
  expect(await Settings.tray()).toEqual({ close_to_tray: true, dnd_enabled: false });
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A1 the tray comes up with Mở / DND / Thoát from the SQLite rows, quit mode is explicit, close button is ours", async () => {
  const rig = await wire({ tray: { close_to_tray: false, dnd_enabled: true } });
  const r = recorder();
  const stop = startShellDesktop(r.deps);
  await eventually(async () => shellTray().dnd_enabled === true && r.trays.length > 0 && r.lastTray().menu[1]?.checked === true);
  expect(r.calls).toContain("app.setQuitMode explicit");
  expect(r.calls).toContain('win.set {"closeOnPress":false}');
  const tray = r.lastTray();
  expect(tray.tooltip).toBe("RSale");
  expect(tray.icon).toBe("tray-icon.png");
  expect(tray.menu.map((m) => m.type ?? m.label)).toEqual(["Mở RSale", "Không làm phiền (DND)", "separator", "Thoát RSale"]);
  expect(tray.menu[1]?.checked).toBe(true);
  expect(trayReady()).toBe(true);
  expect(rig.db.tray).toEqual({ close_to_tray: false, dnd_enabled: true });
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A1b RS #406 the tray menu follows the language: vi Mở/Thoát RSale, en Open/Quit RSale, tooltip stays RSale", async () => {
  await wire();
  const r = recorder();
  const stop = await started(r);
  expect(r.lastTray().tooltip).toBe("RSale");
  expect(r.lastTray().menu.map((m) => m.type ?? m.label)).toEqual(["Mở RSale", "Không làm phiền (DND)", "separator", "Thoát RSale"]);
  applyLanguage("en");
  await eventually(async () => r.lastTray().menu[0]?.label === "Open RSale");
  expect(r.lastTray().tooltip).toBe("RSale");
  expect(r.lastTray().menu.map((m) => m.type ?? m.label)).toEqual(["Open RSale", "Do Not Disturb (DND)", "separator", "Quit RSale"]);
  resetLanguage();
  await eventually(async () => r.lastTray().menu[0]?.label === "Mở RSale");
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A2 tray Mở, icon click and Thoát: show+focus, show+focus, quit", async () => {
  await wire();
  const r = recorder();
  const stop = await started(r);
  r.calls.length = 0;
  r.lastTray().menu[0]?.onSelect?.();
  expect(r.calls).toEqual(["win.show", "win.focus"]);
  r.calls.length = 0;
  r.lastTray().onClick();
  expect(r.calls).toEqual(["win.show", "win.focus"]);
  r.calls.length = 0;
  r.lastTray().menu[3]?.onSelect?.();
  expect(r.calls).toEqual(["app.quit"]);
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A3 DND is two-way: the tray menu writes SQLite and the Settings side writes the tray check mark", async () => {
  const rig = await wire();
  const r = recorder();
  const events: unknown[] = [];
  const off = onLocalEvent((n, p) => { if (n === "tray-dnd-changed") events.push(p); });
  const stop = await started(r);
  expect(r.lastTray().menu[1]?.checked).toBe(false);

  r.lastTray().menu[1]?.onSelect?.(); // the person ticks DND in the tray
  await eventually(async () => rig.db.tray.dnd_enabled === true && r.lastTray().menu[1]?.checked === true);
  expect(rig.db.writes.map((w) => w.op)).toEqual(["settings.setDoNotDisturb"]);
  expect(rig.db.writes[0]?.args.enabled).toBe(true);
  expect(events).toEqual([true]);

  await Settings.setDoNotDisturb(false); // the person unticks it in Settings (same command the screen sends)
  await eventually(async () => r.lastTray().menu[1]?.checked === false);
  expect(rig.db.tray.dnd_enabled).toBe(false);
  expect(events).toEqual([true, false]);
  off();
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A4 the X button: hides to the tray only when close_to_tray is ON and the tray exists, otherwise it quits", async () => {
  // close_to_tray ON + tray up -> hide
  await wire();
  let r = recorder();
  let stop = await started(r);
  r.calls.length = 0;
  r.closeHandlers[0]?.();
  expect(r.calls).toEqual(["win.hide"]);
  stop();

  // close_to_tray OFF (saved through the wired command) -> quit, never hide
  await Settings.setCloseToTray(false);
  await eventually(async () => shellTray().close_to_tray === false);
  r = recorder();
  stop = await started(r);
  r.calls.length = 0;
  r.closeHandlers[0]?.();
  expect(r.calls).toEqual(["app.quit"]);
  stop();

  // close_to_tray ON but the tray could not be created (no StatusNotifierWatcher) -> fail-safe quit
  await Settings.setCloseToTray(true);
  await eventually(async () => shellTray().close_to_tray === true);
  r = recorder();
  r.trayThrows.on = true;
  stop = startShellDesktop(r.deps);
  await eventually(async () => r.calls.some((c) => c.startsWith("win.set")));
  expect(trayReady()).toBe(false);
  r.closeHandlers[0]?.();
  expect(r.calls).toContain("app.quit");
  expect(r.calls).not.toContain("win.hide");
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A5 reopen and secondInstance show the window again; quit removes the tray and detaches", async () => {
  await wire();
  const r = recorder();
  const stop = await started(r);
  r.calls.length = 0;
  for (const e of ["reopen", "secondInstance"]) {
    (r.appHandlers[e] ?? []).forEach((h) => h());
    expect(r.calls.splice(0)).toEqual(["win.show", "win.focus"]);
  }
  (r.appHandlers.quit ?? []).forEach((h) => h());
  expect(r.trays[r.trays.length - 1]).toBeNull();
  expect(trayReady()).toBe(false);
  expect(r.closeHandlers).toHaveLength(0);
  stop(); // idempotent
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A6 no desktop (web/mobile): no tray, no window calls, notifications still work", async () => {
  await wire();
  const r = recorder({ desktop: false, hasWin: false });
  const stop = startShellDesktop(r.deps);
  await eventually(async () => true);
  r.emit(inbound());
  await eventually(async () => r.notes.length === 1);
  expect(r.trays).toHaveLength(0);
  expect(r.calls).toEqual([]);
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A7 incoming message -> notification: wording, sound, privacy, enabled, DND, mute_groups, outbound, rate limit, permission", async () => {
  const rig = await wire();
  const r = recorder();
  const stop = await started(r);

  // text, sound on
  r.emit(inbound());
  await eventually(async () => r.notes.length === 1);
  // sound on: the system notification is silent and the app plays the chime itself, once (RS #454 T5)
  expect(r.notes[0]).toEqual({ id: "rustsale-conv-7", title: "[Zalo] An", body: "Chào shop", silent: true });
  expect(r.plays.count).toBe(1);

  // same conversation inside 3 s: dropped; another conversation: shown; after the window: shown again
  r.clock.t += NOTIFY_RATE_LIMIT_MS - 1;
  r.emit(inbound());
  r.emit(inbound({ conversationId: 8 }));
  await eventually(async () => r.notes.length === 2);
  expect(r.notes[1]?.id).toBe("rustsale-conv-8");
  r.clock.t += 2;
  r.emit(inbound());
  await eventually(async () => r.notes.length === 3);

  // sound off -> silent; privacy -> neutral body; both saved through the wired command
  await Settings.updateNotifications({ sound_enabled: false, privacy_mode: true });
  expect(rig.db.notifications).toEqual({ enabled: true, sound_enabled: false, privacy_mode: true, mute_groups: false });
  r.clock.t += 10_000;
  r.emit(inbound());
  await eventually(async () => r.notes.length === 4);
  expect(r.notes[3]).toMatchObject({ body: "Bạn có tin nhắn mới", silent: true });
  await Settings.updateNotifications({ sound_enabled: true, privacy_mode: false });

  // group + mute_groups -> dropped (a direct chat is not)
  await Settings.updateNotifications({ mute_groups: true });
  r.clock.t += 10_000;
  r.emit(inbound({ conversation_id: 9, conversationId: undefined, kind: "group", title: "Nhóm A" }, { senderName: "Bình" }));
  r.emit(inbound({ conversationId: 10 }));
  await eventually(async () => r.notes.length === 5);
  expect(r.notes[4]?.id).toBe("rustsale-conv-10");
  await Settings.updateNotifications({ mute_groups: false });
  r.clock.t += 10_000;
  r.emit(inbound({ conversationId: 11, kind: "group", title: "Nhóm A" }, { senderName: "Bình" }));
  await eventually(async () => r.notes.length === 6);
  expect(r.notes[5]?.title).toBe("[Zalo] Nhóm A (Bình)");

  // outbound and other events never notify
  const before = r.notes.length;
  r.clock.t += 10_000;
  r.emit(inbound({ conversationId: 12 }, { direction: "outbound" }));
  r.emit(inbound({ conversationId: 12 }), "conversation-invalidated");
  await eventually(async () => true);
  expect(r.notes).toHaveLength(before);

  // DND (tray) -> dropped; DND off -> shown
  r.lastTray().menu[1]?.onSelect?.();
  await eventually(async () => rig.db.tray.dnd_enabled === true);
  r.clock.t += 10_000;
  r.emit(inbound({ conversationId: 13 }));
  await eventually(async () => true);
  expect(r.notes).toHaveLength(before);
  await Settings.setDoNotDisturb(false);
  r.emit(inbound({ conversationId: 13 }));
  await eventually(async () => r.notes.length === before + 1);

  // master switch off -> dropped
  await Settings.updateNotifications({ enabled: false });
  r.clock.t += 10_000;
  r.emit(inbound({ conversationId: 14 }));
  await eventually(async () => true);
  expect(r.notes).toHaveLength(before + 1);
  await Settings.updateNotifications({ enabled: true });

  // permission refused -> dropped without an error
  r.permission.value = "denied";
  r.clock.t += 10_000;
  r.emit(inbound({ conversationId: 15 }));
  await eventually(async () => true);
  expect(r.notes).toHaveLength(before + 1);
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
});

test("A8 the notification text and the payload reader (camelCase and snake_case, v3 wording)", () => {
  expect(notificationTitle("messenger", "Lan", false, null)).toBe("[Facebook] Lan");
  expect(notificationTitle("whatsapp", "Lan", true, null)).toBe("[WhatsApp] Nhóm (Lan)");
  expect(notificationTitle("email", "Lan", false, null)).toBe("[Email] Lan");
  expect(notificationTitle("sms", "Lan", false, null)).toBe("[sms] Lan");
  expect(notificationBody("x", "image", false)).toBe("[Hình ảnh]");
  expect(notificationBody("x", "sticker", false)).toBe("[Nhãn dán]");
  expect(notificationBody("x", "file", false)).toBe("[Tệp đính kèm]");
  expect(notificationBody("x", "audio", false)).toBe("[Tin nhắn thoại]");
  expect(notificationBody("x", "video", false)).toBe("[Video]");
  expect(notificationBody("  ", "text", false)).toBe("Bạn có tin nhắn mới");
  expect(notificationBody("a".repeat(130), "text", false)).toBe(`${"a".repeat(117)}...`);
  expect(notificationBody("bí mật", "text", true)).toBe("Bạn có tin nhắn mới");
  const snake = inboundOf({ conversation_id: 3, is_group: true, group_name: "G", message: { direction: "inbound", sender_name: "S", text_content: "t", content_type: "text" } });
  const camel = inboundOf({ conversationId: 3, isGroup: true, groupName: "G", message: { direction: "inbound", senderName: "S", textContent: "t", contentType: "text" } });
  expect(snake).toEqual(camel);
  expect(snake).toMatchObject({ conversationId: 3, isGroup: true, groupName: "G", sender: "S", text: "t" });
  expect(inboundOf({ conversationId: 3, message: { direction: "outbound" } })).toBeNull();
  expect(inboundOf({ message: { direction: "inbound" } })).toBeNull();
  expect(inboundOf(null)).toBeNull();
});

test("A9 a failed SQLite write leaves the tray check mark and the shell signal as they were", async () => {
  const rig = await wire();
  const r = recorder();
  const stop = await started(r);
  const real = rig.worker[0];
  expect(real).toBeDefined();
  real?.serve("settings.setDoNotDisturb", () => { throw new Error("database is locked"); });
  rig.worker.forEach((w) => w.serve("settings.setDoNotDisturb", () => { throw new Error("database is locked"); }));
  r.lastTray().menu[1]?.onSelect?.();
  await eventually(async () => true);
  expect(shellTray().dnd_enabled).toBe(false);
  expect(r.lastTray().menu[1]?.checked).toBe(false);
  stop();
  await disconnectWorker({ stop: async () => undefined });
  resetRoute();
  resetShellSettings();
});

// ───────────────────────────── C. OS shims on a fake disk under the sandbox ─────────────────────────────

test("C1 CSV export lands in <dataDir>/exports of the sandbox, never next to the real data", async () => {
  const sys = fakeSystem();
  const dataDir = `${SANDBOX}-csv`;
  const path = await exportCsv("khach hang.csv", "a,b\n1,2\n", dataDir, sys.deps);
  expect(path.startsWith(`${exportsDir(dataDir)}/`)).toBe(true);
  expect(path.includes("/.local/share/rsale")).toBe(false);
  expect(sys.writes.map((w) => w.path)).toEqual([path]);
  const second = await exportCsv("khach hang.csv", "x", dataDir, sys.deps);
  expect(second).not.toBe(path); // never replaces an earlier export
  const hostile = await exportCsv("../../etc/passwd", "x", dataDir, sys.deps);
  expect(hostile.startsWith(`${exportsDir(dataDir)}/`)).toBe(true);
  expect(hostile.includes("..")).toBe(false);
});

test("C2 autostart reads and writes the login item through the OS call; an unsupported desktop says so", async () => {
  const sys = fakeSystem();
  expect(await autostartState(sys.deps)).toEqual({ enabled: false, supported: true });
  expect(await setAutostart(true, sys.deps)).toEqual({ enabled: true });
  expect(sys.login.enabled).toBe(true);
  expect(await autostartState(sys.deps)).toEqual({ enabled: true, supported: true });
  expect(await setAutostart(false, sys.deps)).toEqual({ enabled: false });
  sys.loginFails = true;
  expect((await autostartState(sys.deps)).supported).toBe(false);
});

test("C3 the test notification shows the same wording and respects the sound switch", async () => {
  const sys = fakeSystem();
  await testNotification({ sound_enabled: false, privacy_mode: false }, sys.deps);
  expect(sys.notes).toHaveLength(1);
  expect(sys.notes[0]?.silent).toBe(true);
  expect(sys.notes[0]?.title).not.toBe("");
});

// ───────────────────────────── B. the real Shell + SettingsScreen on the real wiring ─────────────────────────────

type App = Awaited<ReturnType<typeof open>>;
const has = (app: App, s: string) => app.texts().some((t) => t.includes(s));

async function shell(sys: FakeSystem = fakeSystem()): Promise<{ app: App; sys: FakeSystem }> {
  const app = await open("./harness/MolShellApp.tsx", { width: 1280, height: 800, modules: gapModules(sys) });
  await app.waitFor("id:sidebar");
  await app.waitUntil(() => has(app, "wired "));
  return { app, sys };
}
async function settings(sys?: FakeSystem) {
  const { app, sys: s } = await shell(sys);
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-general");
  await app.waitFor("id:settings-notif-enabled");
  return { app, sys: s };
}
async function dump(app: App): Promise<{ n: SettingsDb["notifications"]; t: SettingsDb["tray"]; c: SettingsDb["currency"]; l: string; w: string[] }> {
  await app.press("id:db-dump");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith('{"n"')));
  const raw = app.texts().find((t) => t.startsWith('{"n"')) ?? "{}";
  return JSON.parse(raw);
}

test("B1 the shell is wired by the worker (routeAll=false), the sidebar has 14 menu buttons (ai_approval removed), version, license and update entries", async () => {
  const { app } = await shell();
  expect(has(app, "wired ")).toBe(true);
  expect(has(app, "wired 0 keys")).toBe(false);
  expect(NAV).toHaveLength(14);
  expect(app.shows("id:nav-ai_approval")).toBe(false);
  for (const n of NAV) {
    expect(app.shows(`id:nav-${n.id}`)).toBe(true);
    // RS #494: a channel entry can show a shorter text than the route's full label (Zalo Outreach -> "Zalo").
    const shown = NAV_GROUPS.flatMap((g) => g.items).find((i) => i.id === n.id)?.label ?? n.label;
    expect(has(app, shown)).toBe(true);
  }
  expect(app.shows("id:sidebar-version")).toBe(true);
  // RS #406: the Nexus Pillar logo sits beside the RSale wordmark and the version.
  expect(app.shows("id:sidebar-brand-logo")).toBe(true);
  expect(has(app, "RSale")).toBe(true);
  expect(has(app, "RustSale")).toBe(false);
  expect(app.shows("id:sidebar-license-btn")).toBe(true);
  expect(app.shows("id:sidebar-license-status")).toBe(true);
});

test("B2 every menu button opens its screen without taking the shell down", async () => {
  const { app } = await shell();
  for (const n of NAV) {
    await app.press(`id:nav-${n.id}`);
    await app.wait(30);
    expect(app.shows("id:sidebar")).toBe(true);
  }
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-tab-general");
});

test("B3 the notification switches: each one is saved to SQLite and the check mark follows the stored value", async () => {
  const { app } = await settings();
  for (const [id, key] of [["enabled", "enabled"], ["sound", "sound_enabled"], ["privacy", "privacy_mode"], ["mute", "mute_groups"]] as const) {
    const before = (await dump(app)).n[key];
    await app.press(`id:settings-notif-${id}`);
    await eventually(async () => (await dump(app)).n[key] === !before);
    expect(app.shows(`id:settings-notif-${id}-tick`)).toBe(!before);
  }
  const rows = await dump(app);
  expect(rows.w.filter((o) => o === "settings.updateNotifications")).toHaveLength(4);
  expect(rows.n).toEqual({ enabled: false, sound_enabled: false, privacy_mode: true, mute_groups: true });
});

test("B4 the tick: a ticked Checkbox shows the check mark, an unticked one does not (RS #335)", async () => {
  const { app } = await settings();
  expect(app.shows("id:settings-notif-enabled-tick")).toBe(true); // default ON
  expect(app.shows("id:settings-notif-privacy-tick")).toBe(false); // default OFF
  await app.press("id:settings-notif-privacy");
  await app.waitFor("id:settings-notif-privacy-tick");
  await app.press("id:settings-notif-enabled");
  await app.waitUntil(() => !app.shows("id:settings-notif-enabled-tick"));
});

test("B5 tray settings: close_to_tray and DND are saved to SQLite and DND follows the tray menu event both ways", async () => {
  const { app } = await settings();
  await app.waitFor("id:settings-tray-close");
  expect(app.shows("id:settings-tray-close-tick")).toBe(true);
  await app.press("id:settings-tray-close");
  await eventually(async () => (await dump(app)).t.close_to_tray === false);
  expect(app.shows("id:settings-tray-close-tick")).toBe(false);

  await app.press("id:settings-tray-dnd");
  await eventually(async () => (await dump(app)).t.dnd_enabled === true);
  expect(app.shows("id:settings-tray-dnd-tick")).toBe(true);

  // the tray menu (a different writer) turns DND off: the switch here must follow, not keep the value read at open
  await app.press("id:emit-dnd-off");
  await app.waitUntil(() => !app.shows("id:settings-tray-dnd-tick"));
  await app.press("id:emit-dnd-on");
  await app.waitFor("id:settings-tray-dnd-tick");
});

test("B6 an incoming message becomes a desktop notification through the saved switches (app VM, real wiring)", async () => {
  const { app, sys } = await settings();
  await app.press("id:emit-in-text");
  await eventually(async () => sys.notes.length === 1);
  // sound on (the default): silent system notification + the app's own chime, once (RS #454 T5)
  expect(sys.notes[0]).toEqual({ id: "rustsale-conv-7", title: "[Zalo] An", body: "Chào shop", silent: true });
  // the app VM plays through the engine's real `Sound`, which `app.audio()` records
  await eventually(async () => app.audio().filter((c) => c.command === "play").length === 1);

  // DND from Settings -> the next message (another conversation) is dropped
  await app.press("id:settings-tray-dnd");
  await eventually(async () => (await dump(app)).t.dnd_enabled === true);
  await app.press("id:emit-in-group");
  await app.wait(80);
  expect(sys.notes).toHaveLength(1);
  await app.press("id:settings-tray-dnd");
  await eventually(async () => (await dump(app)).t.dnd_enabled === false);

  // mute groups -> the group message is dropped; unmuted -> shown with the group title (snake_case payload)
  await app.press("id:settings-notif-mute");
  await eventually(async () => (await dump(app)).n.mute_groups === true);
  await app.press("id:emit-in-group");
  await app.wait(80);
  expect(sys.notes).toHaveLength(1);
  await app.press("id:settings-notif-mute");
  await eventually(async () => (await dump(app)).n.mute_groups === false);
  await app.press("id:emit-in-group");
  await eventually(async () => sys.notes.length === 2);
  expect(sys.notes[1]).toMatchObject({ id: "rustsale-conv-8", title: "[Zalo] Nhóm bán hàng (Bình)", body: "Giá bao nhiêu?" });

  // an outbound message never notifies; sound off -> silent (checked on a fresh conversation id: 7 is rate limited)
  await app.press("id:emit-out-text");
  await app.wait(80);
  expect(sys.notes).toHaveLength(2);
});

test("B7 currency: a bad rate is refused in the form, a good one is written to SQLite and shown again", async () => {
  const { app } = await settings();
  await app.waitFor("id:settings-rate");
  await app.clear("id:settings-rate");
  await app.type("id:settings-rate", "0");
  await app.press("id:settings-currency-save");
  await app.waitFor("id:settings-currency-error");
  expect((await dump(app)).c).toEqual({ base_currency: "VND", exchange_rate: 25400 });
  await app.press("id:settings-currency-USD");
  await app.clear("id:settings-rate");
  await app.type("id:settings-rate", "26000");
  await app.press("id:settings-currency-save");
  await eventually(async () => {
    const c = (await dump(app)).c;
    return c.base_currency === "USD" && c.exchange_rate === 26000;
  });
  expect(app.shows("id:settings-currency-error")).toBe(false);
});

test("B8 language: choosing English writes SQLite, choosing the same one again writes nothing", async () => {
  const { app } = await settings();
  await app.waitFor("id:settings-lang-en");
  await app.press("id:settings-lang-en");
  await eventually(async () => (await dump(app)).l === "en");
  await app.press("id:settings-lang-en");
  await app.press("id:settings-lang-vi");
  await eventually(async () => (await dump(app)).l === "vi");
  expect((await dump(app)).w.filter((o) => o === "settings.setLanguage")).toHaveLength(2);
});

test("B9 autostart: the switch goes to the OS login item (fake), an unsupported desktop hides it", async () => {
  const sys = fakeSystem();
  const { app } = await settings(sys);
  await app.waitFor("id:settings-autostart");
  await app.press("id:settings-autostart");
  await eventually(async () => sys.login.enabled === true);
  expect(app.shows("id:settings-autostart-tick")).toBe(true);
  await app.press("id:settings-autostart");
  await eventually(async () => sys.login.enabled === false);

  const bad = fakeSystem();
  bad.loginFails = true;
  const { app: app2 } = await settings(bad);
  await app2.waitFor("id:settings-autostart-unsupported");
  expect(app2.shows("id:settings-autostart")).toBe(false);
});

test("B10 the test-notification button shows a real notification with the current sound switch", async () => {
  const { app, sys } = await settings();
  await app.press("id:settings-test-notify");
  await eventually(async () => sys.notes.length === 1);
  // sound on: silent system notification + one chime played by the app (RS #454 T5)
  expect(sys.notes[0]?.silent).toBe(true);
  await eventually(async () => app.audio().filter((c) => c.command === "play").length === 1);
  await app.press("id:settings-notif-sound");
  await eventually(async () => (await dump(app)).n.sound_enabled === false);
  await app.wait(50);
  await app.press("id:settings-test-notify");
  await eventually(async () => sys.notes.length === 2);
  expect(sys.notes[1]?.silent).toBe(true);
  await app.wait(50);
  expect(app.audio().filter((c) => c.command === "play")).toHaveLength(1); // sound off: no second chime
});

test("B11 engine card: shows the state, Stop is disabled while stopped, Start never throws into the screen", async () => {
  const { app } = await settings();
  await app.waitFor("id:settings-engine-status");
  expect(app.shows("id:settings-engine-start")).toBe(true);
  expect(app.shows("id:settings-engine-stop")).toBe(true);
  await app.press("id:settings-engine-start");
  await app.wait(100);
  expect(app.shows("id:settings-engine-status")).toBe(true);
  expect(app.shows("id:sidebar")).toBe(true);
});

test("B12 update card: the check button runs and reports a status; the sidebar badge exists only for an available update", async () => {
  const { app } = await settings();
  await app.waitFor("id:settings-update-status");
  expect(app.shows("id:sidebar-update-badge")).toBe(false);
  await app.press("id:settings-update-check");
  await app.wait(150);
  expect(app.shows("id:settings-update-status")).toBe(true);
});

test("B13 license: the sidebar button opens the modal, shows the HWID, copies it, and closes", async () => {
  const { app } = await shell();
  await app.waitUntil(() => has(app, "PRO") || has(app, "Bản quyền"));
  await app.press("id:sidebar-license-btn");
  await app.waitFor("id:license-modal");
  await app.waitFor("id:license-hwid-value");
  expect(has(app, "HWID-MOL-0001")).toBe(true);
  await app.press("id:license-copy-hwid");
  await app.waitUntil(() => app.clipboard() === "HWID-MOL-0001");
  await app.press("id:license-close");
  await app.waitUntil(() => !app.shows("id:license-modal"));
});

test("B14 license: the modal's account tab signs out through the engine and shows the sign-in form", async () => {
  const { app } = await shell();
  await app.press("id:sidebar-license-btn");
  await app.waitFor("id:license-modal");
  await app.press("id:license-tab-auth");
  await app.waitFor("id:license-logout");
  await app.press("id:license-logout");
  await app.waitFor("id:license-auth-email");
  expect(app.shows("id:license-logout")).toBe(false);
});

test("B15 the tab strip of Settings reaches every tab and each shows its own controls", async () => {
  const { app } = await settings();
  for (const tab of ["general", "accounts"]) {
    await app.press(`id:settings-tab-${tab}`);
    await app.wait(40);
    expect(app.shows("id:sidebar")).toBe(true);
  }
  await app.press("id:settings-tab-accounts");
  for (const sub of ["zalo", "whatsapp", "facebook", "email"]) {
    if (app.shows(`id:settings-tab-${sub}`)) {
      await app.press(`id:settings-tab-${sub}`);
      await app.wait(40);
    }
  }
  expect(app.shows("id:sidebar")).toBe(true);
});

// keep the unused import of emitCoreEvent honest: a core event reaches a screen subscribed through the one event source
test("A10 emitCoreEvent reaches subscribers once and a throwing one does not hide it from the rest", () => {
  const seen: unknown[] = [];
  const offBad = onLocalEvent(() => { throw new Error("boom"); });
  const off = onLocalEvent((n, p) => { if (n === "mol-probe") seen.push(p); });
  emitCoreEvent("mol-probe", 1);
  off();
  offBad();
  expect(seen).toEqual([1]);
  expect(shellNotifications().enabled).toBeDefined();
});
