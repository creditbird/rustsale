/**
 * RS #488: the inbox filters survive leaving and re-entering the Hội thoại screen for the whole session (until the app
 * quits): module-level signals, not component state. The search text is not kept (it clears with the box).
 *
 * RS #510: the chosen platforms (Zalo, Messenger, WhatsApp, ...) also survive a restart: a UI preference in the app's
 * key-value `Storage` (`rs.ui.inboxChannels`, a JSON array of channel ids), never in the message database.
 */
import { signal, Storage } from "nsh";
import { parseChannelSelection, type InboxChannels, type InboxTab } from "./inboxFilter";
import type { FilterableChannelId } from "./channelRegistry";

export const KEY_INBOX_CHANNELS = "rs.ui.inboxChannels";

export const sessionTab = signal<InboxTab>("all");
/** The platforms the inbox is narrowed to; empty means every platform. */
export const sessionChannels = signal<readonly FilterableChannelId[]>([]);

let loading: Promise<void> | null = null;
/** True once the user chose platforms this session: a read that lands later must not overwrite the choice. */
let touched = false;

/** Reads the saved platforms once (a later call returns the same promise). A missing or broken value means "every platform". */
export function loadInboxChannels(): Promise<void> {
  if (loading === null) {
    loading = (async () => {
      try {
        const raw = await Storage.getItem(KEY_INBOX_CHANNELS);
        if (raw === null || raw === undefined) return;
        const saved = parseChannelSelection(JSON.parse(raw));
        // a choice the user made before the read landed wins over the saved one
        if (!touched) sessionChannels.set(saved);
      } catch {
        /* an unreadable store or value only loses the preference */
      }
    })();
  }
  return loading;
}

/** Sets the platforms and remembers them for the next launch. */
export function setInboxChannels(next: InboxChannels): void {
  const clean = parseChannelSelection(next);
  touched = true;
  sessionChannels.set(clean);
  void (async () => {
    try {
      await loading;
      await Storage.setItem(KEY_INBOX_CHANNELS, JSON.stringify(clean));
    } catch {
      /* a full or blocked store only loses the preference for the next launch */
    }
  })();
}

/** Test hook: forget what was read, so the next `loadInboxChannels` reads the store again. */
export function resetInboxChannelsForTests(): void {
  loading = null;
  touched = false;
  sessionChannels.set([]);
}
