/**
 * RS #454 Track 5: the sound of a desktop notification.
 *
 * Why it exists: `Notifications.show({ silent: false })` only asks the system for "its" sound. On Linux the daemon
 * (xfce4-notifyd, dunst, mako, ...) plays nothing unless the notification names a `sound-file`, and NSH sends that hint only
 * for `options.sound`. So "Âm thanh" was ticked and nothing was heard.
 *
 * What it does, for one notification:
 *   - sound off          -> show it `silent: true`, play nothing;
 *   - sound on, and `Sound` works here -> show it `silent: true` and play the bundled chime ourselves, once: the
 *     system never plays a second one, so there is exactly one beep on every desktop;
 *   - sound on, `Sound` unavailable or its load failed -> show it `silent: false` with the bundled file as
 *     `options.sound`, so the system plays that one file (still one beep, never two).
 * The chime is decoded once and kept (one `Sound`, a few hundred KB of PCM at most); `dispose()` frees it.
 * The chime is only played after the system took the notification (`show` resolved `true`).
 */
import { Sound } from "nsh";
import notificationWav from "../assets/notification.wav";

/** The part of an NSH `Sound` this module uses. */
export interface SoundPlayer {
  play(): void;
  dispose?(): void;
}

/** What loads the chime: the real `Sound`, or a stand-in in a test. */
export interface SoundBackend {
  /** Whether sound plays here (`Sound.available()`). */
  available(): Promise<boolean>;
  /** Decodes the file at `src` (`Sound.load`). */
  load(src: string): Promise<SoundPlayer>;
  /** The bundled chime: the asset's path, also what `options.sound` gets in the fallback. */
  src: string;
}

/** A notification as the shells build it, before the sound decides `silent` and `sound`. */
export interface NoteText {
  id: string;
  title: string;
  body: string;
}

/** What `Notifications.show` is given. */
export interface ShownNote extends NoteText {
  silent: boolean;
  /** Only in the fallback: the chime for the system to play. */
  sound?: string;
}

export interface NotificationSound {
  /** Shows `note` through `show` with the right `silent`/`sound`, and plays the chime once after a successful show. */
  present(show: (note: ShownNote) => Promise<boolean>, note: NoteText, soundEnabled: boolean): Promise<boolean>;
  /** Loads the chime now (once), so the first notification does not wait for it. Never throws. */
  preload(): Promise<void>;
  /** Frees the decoded chime; a later `present` loads it again. */
  dispose(): void;
}

/** The real system: NSH's `Sound` and the chime shipped in `app/assets`. */
export function realSoundBackend(): SoundBackend {
  return {
    available: () => Sound.available(),
    load: (src) => Sound.load(src),
    src: notificationWav as unknown as string,
  };
}

export function createNotificationSound(backend: SoundBackend): NotificationSound {
  /** One load for every caller (a burst of messages shares it); `null` inside when the chime cannot play here. */
  let loading: Promise<SoundPlayer | null> | null = null;

  const player = (): Promise<SoundPlayer | null> => {
    if (loading === null) {
      loading = (async () => {
        try {
          if (!(await backend.available())) return null;
          return await backend.load(backend.src);
        } catch {
          return null;
        }
      })();
    }
    return loading;
  };

  return {
    async present(show, note, soundEnabled) {
      if (!soundEnabled) return show({ ...note, silent: true });
      const chime = await player();
      if (chime === null) return show({ ...note, silent: false, sound: backend.src });
      const shown = await show({ ...note, silent: true });
      if (shown) {
        try { chime.play(); } catch { /* a refused sound never turns a shown notification into an error */ }
      }
      return shown;
    },
    async preload() {
      await player();
    },
    dispose() {
      const old = loading;
      loading = null;
      if (old === null) return;
      void old.then((p) => {
        try { p?.dispose?.(); } catch { /* already freed */ }
      });
    },
  };
}

let shared: NotificationSound | null = null;

/** The one chime of the app, on the real system. */
export function sharedNotificationSound(): NotificationSound {
  if (shared === null) shared = createNotificationSound(realSoundBackend());
  return shared;
}
