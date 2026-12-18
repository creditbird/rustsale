/**
 * RS-V4 #335: the desktop shell the person actually sees, wired to the real OS (NSH 0.8 `nsh/desktop`, `nsh`):
 *
 * - the system tray icon and its menu (`Mở RSale`, `Không làm phiền`, `Thoát RSale` (localized with `t()`));
 * - closing the window: with `close_to_tray` ON and a tray that really exists the window hides; otherwise the X button
 *   quits. This fail-safe is the point: a tray that did not come up must never leave a hidden window and a background
 *   process with nothing to bring them back;
 * - `reopen` / `secondInstance` (a second launch, `singleInstance` in nsh.json) show the hidden window again;
 * - the `quit` cleanup (tray removed);
 * - desktop notifications for an incoming message, obeying the four notification switches and do-not-disturb.
 *
 * Until now `shellSettings.ts` held the switches but nothing read them: the Settings screen saved `close_to_tray` and
 * the shell ignored it. Every system call comes through `ShellDesktopDeps`, so a test can swap the OS for a recorder;
 * `realShellDeps()` is the real one.
 */
import { effect, Notifications, signal } from "nsh";
import { Application, currentWindow, isAvailable, Tray } from "nsh/desktop";
import trayIcon from "../assets/tray-icon.png";
import { Conversations, Settings } from "./coreBridge";
import { startCore } from "./core";
import { subscribeCoreEvents } from "./coreEventSource";
import { applyCurrency } from "./currency";
import { applyLanguage, t } from "./i18n";
import { route, type RouteId } from "./nav";
import { type NotificationSound, type ShownNote, sharedNotificationSound } from "./notificationSound";
import {
  activeConversationId,
  applyNotifications,
  applyTray,
  getConversationMeta,
  isConversationMuted,
  rememberConversationMeta,
  rememberInboxRows,
  setWindowVisible,
  shellNotifications,
  shellTray,
  shouldHideOnClose,
  windowVisible,
  type ConversationNotifyMeta,
} from "./shellSettings";

/** The part of a window the shell drives. */
export interface ShellWindow {
  set(attributes: { closeOnPress?: boolean }): void;
  show(): void;
  hide(): void;
  focus(): void;
  on(event: "closePress", listener: () => void): () => void;
}

export interface TrayMenuItem {
  label?: string;
  type?: "separator";
  checked?: boolean;
  onSelect?: () => void;
}

export interface TrayOptions {
  icon: string;
  tooltip: string;
  onClick: () => void;
  menu: TrayMenuItem[];
}

export interface ShellDesktopDeps {
  /** `nsh/desktop`'s `isAvailable`: false on iOS, Android, the web. */
  desktopAvailable: boolean;
  win: ShellWindow | null;
  tray: { set(options: TrayOptions | null): void };
  app: {
    quit(): void;
    setQuitMode(mode: "platform" | "lastWindowClosed" | "explicit"): void;
    on(event: "reopen" | "secondInstance" | "quit", listener: () => void): () => void;
  };
  notifications: {
    requestPermission(): Promise<string>;
    show(note: ShownNote): Promise<boolean>;
  };
  /** The chime of a notification (RS #454 T5): decides `silent`/`sound` and plays it once. */
  sound: NotificationSound;
  icon: string;
  settings: {
    tray(): Promise<unknown>;
    notifications(): Promise<unknown>;
    setDoNotDisturb(enabled: boolean): Promise<unknown>;
    language?(): Promise<unknown>;
    currency?(): Promise<unknown>;
  };
  /** Optional fallback lookup when a `conversation-message-delta` omits `isGroup`/`groupName` and the cache misses. */
  lookupConversation?: (conversationId: number) => Promise<ConversationNotifyMeta | null>;
  /** Optional window focus/visibility probe; defaults to `windowVisible()`. */
  isWindowFocused?: () => boolean;
  /** Optional current route probe; defaults to `route()`. */
  currentRoute?: () => RouteId;
  subscribe(listener: (name: string, payload: unknown) => void): () => void;
  /** Resolves when the worker and engine are up (`startCore()`); the saved switches are read only after it. */
  ready(): Promise<void>;
  /** Milliseconds since the epoch (rate limit). */
  now(): number;
}

/** Real system calls. Call it inside a component: `currentWindow()` needs the window the component renders in. */
export function realShellDeps(): ShellDesktopDeps {
  const win = isAvailable ? (currentWindow() as unknown as ShellWindow & { isFocused?: () => boolean }) : null;
  return {
    desktopAvailable: isAvailable,
    win,
    tray: { set: (options) => Tray.set(options as never) },
    app: {
      quit: () => Application.quit(),
      setQuitMode: (mode) => Application.setQuitMode(mode),
      on: (event, listener) => Application.on(event as "quit", listener),
    },
    notifications: {
      requestPermission: () => Notifications.requestPermission(),
      show: (note) => Notifications.show(note),
    },
    sound: sharedNotificationSound(),
    icon: trayIcon as unknown as string,
    settings: {
      tray: () => Settings.tray() as Promise<unknown>,
      notifications: () => Settings.notifications() as Promise<unknown>,
      setDoNotDisturb: (enabled) => Settings.setDoNotDisturb(enabled) as Promise<unknown>,
      language: () => Settings.language() as Promise<unknown>,
      currency: () => Settings.currency() as Promise<unknown>,
    },
    lookupConversation: async (conversationId) => {
      const cached = getConversationMeta(conversationId);
      if (cached !== null) return cached;
      const page = (await Conversations.inboxPage({}, null, 200)) as { items?: unknown[] } | null;
      if (page && Array.isArray(page.items)) rememberInboxRows(page.items);
      return getConversationMeta(conversationId);
    },
    isWindowFocused: () => {
      if (!windowVisible()) return false;
      if (win && typeof win.isFocused === "function") {
        try { return Boolean(win.isFocused()); } catch { /* fallback to windowVisible */ }
      }
      return true;
    },
    currentRoute: () => route(),
    subscribe: subscribeCoreEvents,
    ready: () => startCore(),
    now: () => Date.now(),
  };
}

/** True only while the system tray icon really is on screen (`Tray.set` did not throw). Read by the close fail-safe. */
export const trayReady = signal(false);

/** One notification per conversation per this many ms, like v3's `RATE_LIMIT_WINDOW`. */
export const NOTIFY_RATE_LIMIT_MS = 3_000;

/** Same words as v3's `format_notification_title`, hiding sender & group names when `privacyMode` is enabled. */
export function notificationTitle(
  channel: string,
  sender: string,
  isGroup: boolean,
  groupName: string | null,
  privacyMode = false,
): string {
  const tag =
    channel === "zalo" ? "[Zalo]" : channel === "messenger" || channel === "facebook" ? "[Facebook]" : channel === "whatsapp" ? "[WhatsApp]" : channel === "email" ? "[Email]" : `[${channel}]`;
  if (privacyMode) return `${tag} Tin nhắn mới`;
  if (isGroup) return groupName ? `${tag} ${groupName} (${sender})` : `${tag} Nhóm (${sender})`;
  return `${tag} ${sender}`;
}

/** Same words as v3's `format_notification_body`. */
export function notificationBody(text: string, contentType: string, privacyMode: boolean): string {
  if (privacyMode) return "Bạn có tin nhắn mới";
  switch (contentType) {
    case "image": return "[Hình ảnh]";
    case "sticker": return "[Nhãn dán]";
    case "file": return "[Tệp đính kèm]";
    case "audio": return "[Tin nhắn thoại]";
    case "video": return "[Video]";
  }
  const t = text.trim();
  if (t === "") return "Bạn có tin nhắn mới";
  const chars = Array.from(t);
  return chars.length > 120 ? `${chars.slice(0, 117).join("")}...` : t;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v !== "" ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** What a notification needs out of one `conversation-message-delta` payload; `null` for anything that is not a new inbound message. camelCase (engine) and snake_case (v3) both read. */
export interface InboundMessage {
  conversationId: number;
  channel: string;
  sender: string;
  text: string;
  contentType: string;
  isGroup: boolean;
  groupName: string | null;
}

export function inboundOf(payload: unknown): InboundMessage | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const m = (typeof p.message === "object" && p.message !== null ? p.message : null) as Record<string, unknown> | null;
  if (m === null) return null;
  if (str(m.direction) !== "inbound") return null;
  const conversationId = num(p.conversationId) ?? num(p.conversation_id) ?? num(m.conversationId) ?? num(m.conversation_id);
  if (conversationId === null) return null;
  const kind = str(p.kind) ?? str(m.conversationKind) ?? str(m.conversation_kind);
  const isGroup = p.isGroup === true || p.is_group === true || m.isGroup === true || m.is_group === true || kind === "group";
  return {
    conversationId,
    channel: str(p.channel) ?? str(m.channel) ?? "zalo",
    sender: str(m.senderName) ?? str(m.sender_name) ?? str(m.senderDisplayName) ?? str(m.sender_display_name) ?? "Khách hàng",
    text: str(m.textContent) ?? str(m.text_content) ?? "",
    contentType: str(m.contentType) ?? str(m.content_type) ?? "text",
    isGroup,
    groupName: str(p.groupName) ?? str(p.group_name) ?? str(p.title) ?? null,
  };
}

/** True when the raw delta payload explicitly carried a group/kind flag rather than omitting it. */
function hasExplicitGroupInfo(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const p = payload as Record<string, unknown>;
  const m = (typeof p.message === "object" && p.message !== null ? p.message : null) as Record<string, unknown> | null;
  if (typeof p.isGroup === "boolean" || typeof p.is_group === "boolean" || str(p.kind) !== null) return true;
  if (m !== null && (typeof m.isGroup === "boolean" || typeof m.is_group === "boolean" || str(m.conversationKind) !== null || str(m.conversation_kind) !== null)) return true;
  return false;
}

/**
 * Starts the shell. Returns the function that stops it (also run on quit). Every step is fail-safe: a missing tray means
 * the X button quits, a failed notification is dropped, a failed settings read keeps the defaults.
 */
export function startShellDesktop(deps: ShellDesktopDeps): () => void {
  const stops: Array<() => void> = [];
  let stopped = false;
  const lastNotified = new Map<number, number>();

  const showWindow = () => {
    setWindowVisible(true);
    deps.win?.show();
    deps.win?.focus();
  };
  const toggleDnd = () => {
    const next = !shellTray().dnd_enabled;
    void deps.settings.setDoNotDisturb(next).catch(() => undefined);
  };
  const isViewingConversation = (conversationId: number): boolean => {
    const focused = deps.isWindowFocused ? deps.isWindowFocused() : windowVisible();
    const activeRoute = deps.currentRoute ? deps.currentRoute() : route();
    return focused && activeRoute === "conversation" && activeConversationId() === conversationId;
  };

  // 1. The real switches from the database, before the person opens Settings.
  void (async () => {
    try { await deps.ready(); } catch { /* the first screen shows the start error; the defaults stay */ return; }
    if (stopped) return;
    try { applyTray(await deps.settings.tray()); } catch { /* keeps DEFAULT_TRAY */ }
    try { applyNotifications(await deps.settings.notifications()); } catch { /* keeps DEFAULT_NOTIFICATIONS */ }
    // Decode the chime now (once), so the first message does not wait for it.
    if (shellNotifications().sound_enabled) void deps.sound.preload();
    if (deps.settings.language) {
      try { applyLanguage(await deps.settings.language()); } catch { /* keeps DEFAULT_LANGUAGE */ }
    }
    if (deps.settings.currency) {
      try { applyCurrency(await deps.settings.currency()); } catch { /* keeps DEFAULT_CURRENCY */ }
    }
  })();

  if (deps.desktopAvailable) {
    // 2. Quit mode, close button, second launch.
    try { deps.app.setQuitMode("explicit"); } catch { /* the default quit mode stays; the close handler below still quits */ }
    deps.win?.set({ closeOnPress: false });
    if (deps.win !== null) {
      stops.push(
        deps.win.on("closePress", () => {
          // Fail-safe: hide only when the person chose it AND the tray icon exists to bring the window back.
          if (shouldHideOnClose() && trayReady()) {
            setWindowVisible(false);
            deps.win?.hide();
          } else {
            deps.app.quit();
          }
        }),
      );
    }
    stops.push(deps.app.on("reopen", showWindow));
    stops.push(deps.app.on("secondInstance", showWindow));
    stops.push(deps.app.on("quit", () => stop()));

    // 3. The tray; it follows the do-not-disturb switch (the menu check mark).
    const trayStop = effect(() => {
      const dnd = shellTray().dnd_enabled;
      try {
        deps.tray.set({
          icon: deps.icon,
          tooltip: "RSale",
          onClick: showWindow,
          menu: [
            { label: t("tray.open"), onSelect: showWindow },
            { label: t("tray.dnd"), checked: dnd, onSelect: toggleDnd },
            { type: "separator" },
            { label: t("tray.quit"), onSelect: () => deps.app.quit() },
          ],
        });
        trayReady.set(true);
      } catch {
        trayReady.set(false);
      }
    });
    if (typeof trayStop === "function") stops.push(trayStop as () => void);
  }

  // 4. Desktop notifications for an incoming message.
  stops.push(
    deps.subscribe((name, payload) => {
      if (name !== "conversation-message-delta") return;
      const msg = inboundOf(payload);
      if (msg === null) return;
      const explicitGroup = hasExplicitGroupInfo(payload);
      if (explicitGroup) {
        rememberConversationMeta(msg.conversationId, { isGroup: msg.isGroup, groupName: msg.groupName });
      }
      const prefs = shellNotifications();
      if (!prefs.enabled || shellTray().dnd_enabled) return;
      // RS #426: a muted conversation never raises a notification (no toast, no sound).
      if (isConversationMuted(msg.conversationId, deps.now())) return;
      if (isViewingConversation(msg.conversationId)) return;

      void (async () => {
        try {
          let isGroup = msg.isGroup;
          let groupName = msg.groupName;
          if (!explicitGroup || (isGroup && groupName === null)) {
            const cached = getConversationMeta(msg.conversationId);
            if (cached !== null) {
              if (!explicitGroup) isGroup = cached.isGroup;
              if (groupName === null) groupName = cached.groupName;
            } else if (deps.lookupConversation) {
              try {
                const looked = await deps.lookupConversation(msg.conversationId);
                if (looked !== null) {
                  rememberConversationMeta(msg.conversationId, looked);
                  if (!explicitGroup) isGroup = looked.isGroup;
                  if (groupName === null) groupName = looked.groupName;
                }
              } catch { /* fail-safe: keep payload defaults when lookup is unavailable */ }
            }
          }
          if (stopped) return;
          const latestPrefs = shellNotifications();
          if (!latestPrefs.enabled || shellTray().dnd_enabled) return;
          if (isConversationMuted(msg.conversationId, deps.now())) return;
          if (latestPrefs.mute_groups && isGroup) return;
          if (isViewingConversation(msg.conversationId)) return;

          const now = deps.now();
          const last = lastNotified.get(msg.conversationId);
          if (last !== undefined && now - last < NOTIFY_RATE_LIMIT_MS) return;
          lastNotified.set(msg.conversationId, now);

          if ((await deps.notifications.requestPermission()) !== "granted") return;
          await deps.sound.present(
            (note) => deps.notifications.show(note),
            {
              id: `rustsale-conv-${msg.conversationId}`,
              title: notificationTitle(msg.channel, msg.sender, isGroup, groupName, latestPrefs.privacy_mode),
              body: notificationBody(msg.text, msg.contentType, latestPrefs.privacy_mode),
            },
            latestPrefs.sound_enabled,
          );
        } catch { /* a refused notification is dropped, never an error dialog */ }
      })();
    }),
  );

  function stop() {
    if (stopped) return;
    stopped = true;
    for (const s of stops.splice(0)) {
      try { s(); } catch { /* already gone */ }
    }
    if (trayReady()) {
      try { deps.tray.set(null); } catch { /* the OS removes it on exit anyway */ }
      trayReady.set(false);
    }
  }
  return stop;
}
