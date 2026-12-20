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
/** RS #522: "Chọn tất cả" is remembered as a mode ("1"), not as the list of platforms that existed at click time. */
export const KEY_INBOX_ALL = "rs.ui.inboxChannelsAll";

export const sessionTab = signal<InboxTab>("all");
/** The platforms the inbox is narrowed to; empty means every platform. */
export const sessionChannels = signal<readonly FilterableChannelId[]>([]);
/**
 * RS #522: "Chọn tất cả" is on: every platform is ticked now AND any platform that shows up later (Telegram, a new
 * account) counts as ticked too. The list above is empty while this is on; it is no filter.
 */
export const sessionAllPlatforms = signal<boolean>(false);

let loading: Promise<void> | null = null;
/** True once the user chose platforms this session: a read that lands later must not overwrite the choice. */
let touched = false;

/** Reads the saved platforms once (a later call returns the same promise). A missing or broken value means "every platform". */
export function loadInboxChannels(): Promise<void> {
  if (loading === null) {
    loading = (async () => {
      try {
        const raw = await Storage.getItem(KEY_INBOX_CHANNELS);
        const all = await Storage.getItem(KEY_INBOX_ALL);
        // a choice the user made before the read landed wins over the saved one
        if (touched) return;
        if (raw !== null && raw !== undefined) sessionChannels.set(parseChannelSelection(JSON.parse(raw)));
        if (all === "1") sessionAllPlatforms.set(true);
      } catch {
        /* an unreadable store or value only loses the preference */
      }
    })();
  }
  return loading;
}

/**
 * Sets the platforms and remembers them for the next launch. `all` turns the "Chọn tất cả" mode on (the list is then
 * kept empty: the mode, not a frozen list, is the choice).
 */
export function setInboxChannels(next: InboxChannels, all = false): void {
  const clean = all ? [] : parseChannelSelection(next);
  touched = true;
  sessionChannels.set(clean);
  sessionAllPlatforms.set(all);
  void (async () => {
    try {
      await loading;
      await Storage.setItem(KEY_INBOX_CHANNELS, JSON.stringify(clean));
      await Storage.setItem(KEY_INBOX_ALL, all ? "1" : "0");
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
  sessionAllPlatforms.set(false);
}
