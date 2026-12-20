/**
 * RS #494 (Wave 2 Hội thoại): small client-side UI preferences kept in the app's key-value `Storage` (no core key, no
 * database): the sidebar rail (collapsed to 64px icons or full width), the chat wallpaper pattern (on or flat) and the
 * unread total the sidebar badge shows. Each preference is a module-level signal, read once at start and written on change.
 */
import { signal, Storage } from "nsh";

const KEY_SIDEBAR = "rs.ui.sidebarCollapsed";
const KEY_PATTERN = "rs.ui.chatPattern";

/** The sidebar is the 64px icon rail. */
export const sidebarCollapsed = signal(false);
/** The chat area shows the doodle pattern (at most 4% ink) instead of a flat colour. */
export const chatPattern = signal(true);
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
  const [side, pattern] = await Promise.all([read(KEY_SIDEBAR), read(KEY_PATTERN)]);
  if (side !== null) sidebarCollapsed.set(side === "1");
  if (pattern !== null) chatPattern.set(pattern !== "0");
}

export function setSidebarCollapsed(next: boolean): void {
  sidebarCollapsed.set(next);
  void write(KEY_SIDEBAR, next);
}

export function setChatPattern(next: boolean): void {
  chatPattern.set(next);
  void write(KEY_PATTERN, next);
}

/** A badge text: `99+` over 99, empty for zero. */
export function badgeText(n: number): string {
  if (n <= 0) return "";
  return n > 99 ? "99+" : String(n);
}
