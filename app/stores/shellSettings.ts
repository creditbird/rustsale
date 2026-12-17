/**
 * RS-V4 #184 (NSH-1): the desktop shell state that v3 kept in memory (`NotificationManager`, `TrayState`),
 * now held as TSX signals and persisted through the `settings.*` worker ops of #303.
 *
 * When `native/` goes away its RAM state goes with it, so the shell reads these signals (close to tray,
 * do-not-disturb, notification sound/privacy) instead of asking the native core. The Settings commands in
 * `settingsWorker.ts` write the database first and update the signals only after the write succeeded.
 *
 * Pure TSX (no native import) so `workerWire.ts` and its tests stay buildable without a Rust core.
 */
import { signal } from "nsh";
import { emitCoreEvent } from "./coreEvents";

export interface ShellNotifications {
  enabled: boolean;
  sound_enabled: boolean;
  privacy_mode: boolean;
  mute_groups: boolean;
}

export interface ShellTray {
  close_to_tray: boolean;
  dnd_enabled: boolean;
}

/** Cached metadata of a conversation used by desktop notifications when delta payloads omit `isGroup`/`groupName`. */
export interface ConversationNotifyMeta {
  isGroup: boolean;
  groupName: string | null;
}

/** The defaults the worker ops answer on a fresh database (`docs/v4/rul-core-db.md`). */
export const DEFAULT_NOTIFICATIONS: ShellNotifications = {
  enabled: true,
  sound_enabled: true,
  privacy_mode: false,
  mute_groups: false,
};
export const DEFAULT_TRAY: ShellTray = { close_to_tray: true, dnd_enabled: false };

const notifications = signal<ShellNotifications>({ ...DEFAULT_NOTIFICATIONS });
const tray = signal<ShellTray>({ ...DEFAULT_TRAY });

/** The conversation currently open on screen, updated by `convWorker.ts` when timelines load or are marked read. */
export const activeConversationId = signal<number | null>(null);

/** Whether the main desktop window is currently visible (not hidden to the tray). */
export const windowVisible = signal<boolean>(true);

const MAX_CONVERSATION_META = 2048;
const conversationMetaCache = new Map<number, ConversationNotifyMeta>();

/** The shell reads these; a read of the signal inside an effect re-runs it when the setting changes. */
export const shellNotifications = notifications;
export const shellTray = tray;

/** Records the conversation currently viewed by the user so active-thread notifications can be suppressed. */
export function setActiveConversationId(conversationId: number | null): void {
  activeConversationId.set(
    typeof conversationId === "number" && Number.isInteger(conversationId) && conversationId > 0
      ? conversationId
      : null,
  );
}

/** Updates whether the desktop window is currently shown (true) or hidden to the tray (false). */
export function setWindowVisible(visible: boolean): void {
  windowVisible.set(visible);
}

/** Stores `conversationId -> { isGroup, groupName }` metadata with a bounded LRU-like cap. */
export function rememberConversationMeta(conversationId: number, meta: ConversationNotifyMeta): void {
  if (!Number.isInteger(conversationId) || conversationId <= 0) return;
  if (conversationMetaCache.has(conversationId)) {
    conversationMetaCache.delete(conversationId);
  } else if (conversationMetaCache.size >= MAX_CONVERSATION_META) {
    const oldest = conversationMetaCache.keys().next().value;
    if (oldest !== undefined) conversationMetaCache.delete(oldest);
  }
  const cleanName = typeof meta.groupName === "string" && meta.groupName.trim() !== "" ? meta.groupName.trim() : null;
  conversationMetaCache.set(conversationId, {
    isGroup: meta.isGroup === true,
    groupName: meta.isGroup === true ? cleanName : null,
  });
}

/** Reads cached metadata for `conversationId`, or `null` on a cache miss. */
export function getConversationMeta(conversationId: number): ConversationNotifyMeta | null {
  return conversationMetaCache.get(conversationId) ?? null;
}

/** Clears cached conversation metadata (tests and worker disconnect). */
export function clearConversationMeta(): void {
  conversationMetaCache.clear();
  conversationMuteCache.clear();
}

/** RS #426: `conversationId -> { isMuted, mutedUntil (ms) }`, kept apart from the group meta so a delta that only knows the group flag never clears a mute. */
interface ConversationMute {
  isMuted: boolean;
  /** Epoch ms the mute ends; `null` = until the person turns it back on. */
  mutedUntil: number | null;
}
const conversationMuteCache = new Map<number, ConversationMute>();

function muteUntilMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e11 ? v * 1000 : v;
  if (typeof v === "string" && v.trim() !== "") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/** Remembers that a conversation is muted (or not) so the desktop shell can silence its notifications. */
export function rememberConversationMute(conversationId: number, isMuted: boolean, mutedUntil?: unknown): void {
  if (!Number.isInteger(conversationId) || conversationId <= 0) return;
  if (!isMuted) {
    conversationMuteCache.delete(conversationId);
    return;
  }
  if (conversationMuteCache.has(conversationId)) {
    conversationMuteCache.delete(conversationId);
  } else if (conversationMuteCache.size >= MAX_CONVERSATION_META) {
    const oldest = conversationMuteCache.keys().next().value;
    if (oldest !== undefined) conversationMuteCache.delete(oldest);
  }
  conversationMuteCache.set(conversationId, { isMuted: true, mutedUntil: muteUntilMs(mutedUntil) });
}

/** True while a conversation is muted: forever (`mutedUntil` null) or until a time that has not passed yet. */
export function isConversationMuted(conversationId: number, nowMs: number = Date.now()): boolean {
  const m = conversationMuteCache.get(conversationId);
  if (m === undefined || !m.isMuted) return false;
  if (m.mutedUntil === null) return true;
  if (m.mutedUntil > nowMs) return true;
  conversationMuteCache.delete(conversationId);
  return false;
}

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}

/** Extracts `conversationId -> { isGroup, groupName }` from `InboxRow` / `InboxItem` rows returned by `inboxPage`. */
export function rememberInboxRows(rows: readonly unknown[]): void {
  for (const raw of rows) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const rowKind = typeof r.kind === "string" ? r.kind : "";
    const rowIsGroup = rowKind === "group";
    const rowTitle = typeof r.title === "string" && r.title.trim() !== "" ? r.title.trim() : null;

    const hasMute = typeof r.isMuted === "boolean" || typeof r.is_muted === "boolean";
    const rowMuted = r.isMuted === true || r.is_muted === true;
    const rowMutedUntil = r.mutedUntil ?? r.muted_until;
    const directId = positiveInt(r.conversationId) ?? positiveInt(r.conversation_id);
    if (directId !== null) {
      rememberConversationMeta(directId, { isGroup: rowIsGroup, groupName: rowIsGroup ? rowTitle : null });
      if (hasMute) rememberConversationMute(directId, rowMuted, rowMutedUntil);
    }
    if (typeof r.key === "string") {
      const m = /^conversation:(\d+)$/.exec(r.key);
      if (m !== null) {
        const keyId = Number(m[1]);
        if (Number.isSafeInteger(keyId) && keyId > 0) {
          rememberConversationMeta(keyId, { isGroup: rowIsGroup, groupName: rowIsGroup ? rowTitle : null });
          if (hasMute) rememberConversationMute(keyId, rowMuted, rowMutedUntil);
        }
      }
    }

    const targets = Array.isArray(r.replyTargets)
      ? r.replyTargets
      : (Array.isArray(r.reply_targets) ? r.reply_targets : []);
    for (const target of targets) {
      if (typeof target !== "object" || target === null) continue;
      const t = target as Record<string, unknown>;
      const tid = positiveInt(t.conversationId) ?? positiveInt(t.conversation_id);
      if (tid === null) continue;
      const tKind = typeof t.conversationKind === "string"
        ? t.conversationKind
        : (typeof t.conversation_kind === "string" ? t.conversation_kind : "");
      const targetIsGroup = rowIsGroup || tKind === "group";
      rememberConversationMeta(tid, { isGroup: targetIsGroup, groupName: targetIsGroup ? rowTitle : null });
      if (hasMute) rememberConversationMute(tid, rowMuted, rowMutedUntil);
    }
  }
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === "boolean" ? v : fallback;
}

/** Reads a worker `settings.notifications` answer into the shell state; a missing member keeps the current one. */
export function applyNotifications(v: unknown): ShellNotifications {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const cur = notifications();
  const next: ShellNotifications = {
    enabled: bool(o.enabled, cur.enabled),
    sound_enabled: bool(o.sound_enabled, cur.sound_enabled),
    privacy_mode: bool(o.privacy_mode, cur.privacy_mode),
    mute_groups: bool(o.mute_groups, cur.mute_groups),
  };
  notifications.set(next);
  return next;
}

/** Reads a worker `settings.tray` answer into the shell state; `tray-dnd-changed` is emitted when do-not-disturb moved. */
export function applyTray(v: unknown): ShellTray {
  const o = (typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;
  const cur = tray();
  const next: ShellTray = {
    close_to_tray: bool(o.close_to_tray, cur.close_to_tray),
    dnd_enabled: bool(o.dnd_enabled, cur.dnd_enabled),
  };
  tray.set(next);
  if (next.dnd_enabled !== cur.dnd_enabled) emitCoreEvent("tray-dnd-changed", next.dnd_enabled);
  return next;
}

/** True when closing the main window should hide it to the tray (v3 `should_hide_on_close`). */
export function shouldHideOnClose(): boolean {
  return tray().close_to_tray;
}

/** Back to the defaults (tests; also used when the worker is disconnected). */
export function resetShellSettings(): void {
  notifications.set({ ...DEFAULT_NOTIFICATIONS });
  tray.set({ ...DEFAULT_TRAY });
  activeConversationId.set(null);
  windowVisible.set(true);
  conversationMetaCache.clear();
  conversationMuteCache.clear();
}
