/**
 * RS #494 (Wave 2 Hội thoại): small client-side UI preferences kept in the app's key-value `Storage` (no core key, no
 * database): the sidebar rail (collapsed to 64px icons or full width), the chat wallpaper pattern (on or flat) and the
 * unread total the sidebar badge shows. Each preference is a module-level signal, read once at start and written on change.
 */
import { signal, Storage } from "nsh";

const KEY_SIDEBAR = "rs.ui.sidebarCollapsed";
const KEY_PATTERN = "rs.ui.chatPattern";
export const KEY_SHOW_RECALLED_ORIGINAL = "rs.ui.showRecalledOriginal";

/** The sidebar is the 64px icon rail. */
export const sidebarCollapsed = signal(false);
/** The chat area shows the doodle pattern (at most 4% ink) instead of a flat colour. */
export const chatPattern = signal(true);
/** RS #543: show preserved original content of recalled messages (italic + strikethrough) for CRM auditing; default on. */
export const showRecalledOriginal = signal(true);
/** Sum of unread messages over every conversation (the Hội thoại badge). */
export const inboxUnreadTotal = signal(0);

let loaded = false;

async function read(key: string): Promise<string | null> {
  try {
    return await Storage.getItem(key);
  } catch {
    return null;
  }
}

async function write(key: string, value: boolean): Promise<void> {
  try {
    await Storage.setItem(key, value ? "1" : "0");
  } catch {
    /* a full or blocked store only loses the preference for the next launch */
  }
}

/** Reads the saved preferences once (a later call is a no-op). */
export async function loadUiPrefs(): Promise<void> {
  if (loaded) return;
  loaded = true;
  const [side, pattern, recalled] = await Promise.all([
    read(KEY_SIDEBAR),
    read(KEY_PATTERN),
    read(KEY_SHOW_RECALLED_ORIGINAL),
  ]);
  if (side !== null) sidebarCollapsed.set(side === "1");
  if (pattern !== null) chatPattern.set(pattern !== "0");
  if (recalled !== null) showRecalledOriginal.set(recalled !== "0" && recalled !== "false");
}

export function setSidebarCollapsed(next: boolean): void {
  sidebarCollapsed.set(next);
  void write(KEY_SIDEBAR, next);
}

export function setChatPattern(next: boolean): void {
  chatPattern.set(next);
  void write(KEY_PATTERN, next);
}

export function setShowRecalledOriginal(next: boolean): void {
  showRecalledOriginal.set(next);
  void write(KEY_SHOW_RECALLED_ORIGINAL, next);
}

/** Tests only: resets in-memory state and allows `loadUiPrefs()` to re-read `Storage`. */
export function resetUiPrefsForTests(): void {
  loaded = false;
  sidebarCollapsed.set(false);
  chatPattern.set(true);
  showRecalledOriginal.set(true);
}

/** A badge text: `99+` over 99, empty for zero. */
export function badgeText(n: number): string {
  if (n <= 0) return "";
  return n > 99 ? "99+" : String(n);
}
