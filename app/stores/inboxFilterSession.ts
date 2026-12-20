/**
 * RS #488: the inbox filters survive leaving and re-entering the Hội thoại screen for the whole session (until the app
 * quits): module-level signals, not component state. The search text is not kept (it clears with the box).
 */
import { signal } from "nsh";
import type { InboxChannel, InboxTab } from "./inboxFilter";

export const sessionTab = signal<InboxTab>("all");
export const sessionChannel = signal<InboxChannel>("all");
