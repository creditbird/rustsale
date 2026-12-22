import { cleanup, effect, Image, keymap, reduceMotion, signal, Text, Video, View, type VideoRef } from "nsh";
import { Button as Base, Dialog, Slider } from "nsh/base";
import { currentWindow, isAvailable, type WindowMode, type WindowRef } from "nsh/desktop";
import { FOCUS, GLASS_HUD_STYLE, Icon } from "../../ui";
import { hhmm } from "../../stores/format";
import { formatBytes } from "../../stores/conversationAdv";
import { formatDuration } from "../../stores/videoAttachment";
import { GlassButton } from "./ImageGalleryModal";

/** What the viewer shows about the video while (and after) it loads. */
export interface VideoViewerItem {
  attachmentId: number;
  fileName: string;
  timestamp?: string | null;
  /** The channel's own thumbnail (`poster`) shown until the first frame. */
  posterUrl?: string | null;
  durationSeconds?: number | null;
  sizeBytes?: number | null;
  /**
   * When set the file cannot be played (e.g. an end-to-end encrypted WhatsApp video the app cannot decrypt yet): the viewer
   * shows this text and offers no retry / open buttons that could not help.
   */
  blockedReason?: string | null;
}

export type VideoViewerStatus = "loading" | "ready" | "error";

export interface VideoViewerModalProps {
  open: () => boolean;
  item: () => VideoViewerItem | null;
  /** `loading`: the media worker is fetching the file; `ready`: `src` is a validated `file://` or loopback stream URL; `error`: `errorMessage` says why. */
  status: () => VideoViewerStatus;
  /** Validated `file://` spool URL or `http://127.0.0.1:<port>/tg-stream/...` URL (set when `status() === "ready"`); video bytes never enter JS. */
  src: () => string;
  /** RS #553: true when `src()` is a live loopback HTTP Range stream (e.g. large Telegram video up to 2 GiB). */
  isStream?: () => boolean;
  errorMessage: () => string;
  onClose: () => void;
  onRetry: () => void;
  onSave: (item: VideoViewerItem) => Promise<void> | void;
  /** "Mở bằng trình phát hệ thống": the fallback when the in-app player cannot decode the file. */
  onOpenExternal: (item: VideoViewerItem) => Promise<void> | void;
}

/** Arrow keys seek by this many seconds; PageUp/PageDown do the same x2. */
export const VIDEO_SEEK_STEP_S = 5;
/** A volume key press changes the volume by this much (0..1). */
export const VIDEO_VOLUME_STEP = 0.1;

/** Clamps a seek target into `[0, duration]` (`duration` 0 = unknown: only the lower bound applies). */
export function clampSeek(target: number, duration: number): number {
  if (!Number.isFinite(target) || target < 0) return 0;
  return duration > 0 ? Math.min(target, duration) : target;
}

export function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 1;
  return Math.max(0, Math.min(1, Math.round(v * 100) / 100));
}

const SLIDER_TRACK = "h-5 justify-center cursor-pointer disabled:cursor-default disabled:opacity-40";
const SLIDER_INDICATOR = "h-1 rounded-full bg-lightbox-edge";
const SLIDER_RANGE = "rounded-full bg-lightbox-ink";
const SLIDER_THUMB =
  "h-3 w-3 rounded-full bg-lightbox-ink transition duration-150 ease-out hover:scale-125 active:scale-110 focus-visible:ring-2 focus-visible:ring-focus motion-reduce:transition-none";

/**
 * RS #526: the in-app video viewer, the same for every channel. A `<Dialog presentation="fullScreen">` with a dark
 * scrim like the photo lightbox: a glass top bar (name, time, size, open in the system player, save, OS fullscreen,
 * close) and, at the bottom, glass playback controls (play/pause, time, seek bar, mute + volume). The `<Video>` plays
 * the validated `file://` of the spool through NSH's native player (GStreamer on Linux), so no video byte enters
 * QuickJS. Space plays/pauses, Left/Right seek 5 s, Up/Down change the volume, M mutes, F toggles window fullscreen,
 * Esc / a press on the dark area closes. While the file is fetched the channel thumbnail shows with a spinner line.
 */
export function VideoViewerModal(props: VideoViewerModalProps) {
  const paused = signal(false);
  const muted = signal(false);
  const volume = signal(1);
  const currentTime = signal(0);
  const durationS = signal(0);
  const scrubbing = signal<number | null>(null);
  const ended = signal(false);
  const buffering = signal(false);
  const playbackError = signal<string | null>(null);
  const isOsFullscreen = signal(false);
  const busyAction = signal<"save" | "open" | null>(null);
  let video: VideoRef | null = null;

  let win: WindowRef | null = null;
  try {
    win = isAvailable ? currentWindow() : null;
  } catch {
    win = null;
  }
  let savedWindowMode: WindowMode | null = null;

  const leaveOsFullscreen = () => {
    if (savedWindowMode === null) return;
    const restore = savedWindowMode;
    savedWindowMode = null;
    isOsFullscreen.set(false);
    try {
      win?.setMode(restore);
    } catch {
      /* headless or a window that is already gone */
    }
  };
  const toggleOsFullscreen = () => {
    if (win === null) return;
    if (savedWindowMode !== null) {
      leaveOsFullscreen();
      return;
    }
    try {
      const mode = win.state()?.mode ?? "normal";
      if (mode === "fullScreen") return;
      savedWindowMode = mode;
      win.setMode("fullScreen");
      isOsFullscreen.set(true);
    } catch {
      savedWindowMode = null;
      isOsFullscreen.set(false);
    }
  };
  const handleClose = () => {
    leaveOsFullscreen();
    props.onClose();
  };
  cleanup(leaveOsFullscreen);

  const item = () => props.item();
  const isStreaming = () => props.isStream?.() === true || props.src().startsWith("http://127.0.0.1:");
  const hasPlayableFile = () => props.status() === "ready" && props.src() !== "" && (item()?.blockedReason ?? "") === "";
  const isReady = () => hasPlayableFile() && playbackError() === null;
  const isError = () => props.status() === "error" || playbackError() !== null || (item()?.blockedReason ?? "") !== "";
  const isLoading = () => props.status() === "loading";
  const total = () => (durationS() > 0 ? durationS() : (item()?.durationSeconds ?? 0));
  const shownTime = () => scrubbing() ?? currentTime();
  const shownError = () => playbackError() ?? ((item()?.blockedReason ?? "") !== "" ? (item()?.blockedReason ?? "") : props.errorMessage());

  // A new video (or a re-open) starts from scratch and plays at once.
  let lastKey: string | null = null;
  effect(() => {
    if (!props.open()) {
      lastKey = null;
      buffering.set(false);
      return;
    }
    const key = `${item()?.attachmentId ?? 0}:${props.src()}`;
    if (key === lastKey) return;
    lastKey = key;
    paused.set(false);
    ended.set(false);
    buffering.set(false);
    currentTime.set(0);
    scrubbing.set(null);
    durationS.set(0);
    playbackError.set(null);
  });

  const togglePlay = () => {
    if (!isReady()) return;
    if (ended()) {
      video?.seek(0);
      ended.set(false);
      currentTime.set(0);
      paused.set(false);
      return;
    }
    paused.set(!paused());
  };
  const seekTo = (seconds: number) => {
    const t = clampSeek(seconds, total());
    video?.seek(t);
    currentTime.set(t);
    if (ended() && (total() <= 0 || t < total())) ended.set(false);
  };
  const seekBy = (delta: number) => {
    if (!isReady()) return;
    seekTo(currentTime() + delta);
  };
  const setVolume = (v: number) => {
    const next = clampVolume(v);
    volume.set(next);
    muted.set(next === 0);
  };
  const toggleMute = () => {
    if (muted() || volume() === 0) {
      muted.set(false);
      if (volume() === 0) volume.set(0.5);
    } else {
      muted.set(true);
    }
  };
  const effectiveVolume = () => (muted() ? 0 : volume());

  effect(() => {
    if (!props.open()) return;
    const unbind = keymap.bind(
      {
        space: togglePlay,
        left: () => seekBy(-VIDEO_SEEK_STEP_S),
        right: () => seekBy(VIDEO_SEEK_STEP_S),
        pageup: () => seekBy(VIDEO_SEEK_STEP_S * 2),
        pagedown: () => seekBy(-VIDEO_SEEK_STEP_S * 2),
        up: () => setVolume(volume() + VIDEO_VOLUME_STEP),
        down: () => setVolume(volume() - VIDEO_VOLUME_STEP),
        m: toggleMute,
        f: toggleOsFullscreen,
      },
      { scope: "app", when: "notEditing" },
    );
    return () => {
      unbind();
    };
  });

  const run = async (kind: "save" | "open") => {
    const cur = item();
    if (!cur || busyAction() !== null || !hasPlayableFile()) return;
    busyAction.set(kind);
    try {
      if (kind === "save") await props.onSave(cur);
      else await props.onOpenExternal(cur);
    } finally {
      busyAction.set(null);
    }
  };

  const subtitle = () => {
    const cur = item();
    if (!cur) return "";
    const parts: string[] = [];
    if ((cur.timestamp ?? "") !== "") parts.push(hhmm(cur.timestamp ?? ""));
    if (typeof cur.sizeBytes === "number" && cur.sizeBytes > 0) parts.push(formatBytes(cur.sizeBytes));
    return parts.join(" · ");
  };
  const timeLabel = () => `${formatDuration(shownTime()) || "0:00"} / ${formatDuration(total()) || "--:--"}`;

  return (
    <Dialog
      testID="video-viewer-modal"
      open={props.open()}
      presentation="fullScreen"
      animation={reduceMotion() ? "none" : "fade"}
      accessibilityLabel={item()?.fileName || "Xem video"}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => {
        if (!e.open) handleClose();
      }}
      class="h-full w-full flex-1 flex-col bg-lightbox-backdrop"
    >
      {/* Closed = nothing mounted: no player and no decoded poster stay alive. */}
      <If when={props.open()}>
        <View class="h-full w-full min-h-0 flex-1 flex-col">
          <View class="shrink-0 flex-row items-center justify-between gap-3 px-4 pt-3 pb-1">
            <View class="min-w-0 flex-1 gap-0.5">
              <Text testID="video-viewer-name" class="min-w-0 truncate text-[13px] font-medium text-lightbox-ink">
                {item()?.fileName ?? "Video"}
              </Text>
              <If when={subtitle() !== ""}>
                <Text testID="video-viewer-sub" class="select-none text-xs text-lightbox-ink-muted tabular-nums">
                  {subtitle()}
                </Text>
              </If>
            </View>
            <View
              testID="video-viewer-toolbar"
              class="shrink-0 flex-row items-center gap-0.5 rounded-full border border-lightbox-edge bg-lightbox-glass p-1"
              style={GLASS_HUD_STYLE}
            >
              <If when={win !== null}>
                <GlassButton
                  testID="video-viewer-fullscreen"
                  icon={isOsFullscreen() ? "minimize" : "maximize"}
                  label={isOsFullscreen() ? "Thoát toàn màn hình" : "Toàn màn hình"}
                  tooltip={isOsFullscreen() ? "Thoát toàn màn hình (F)" : "Toàn màn hình (F)"}
                  onPress={toggleOsFullscreen}
                />
              </If>
              <GlassButton
                testID="video-viewer-open"
                icon="external-link"
                label="Mở bằng trình phát hệ thống"
                tooltip="Mở bằng trình phát hệ thống"
                disabled={!item() || !hasPlayableFile() || busyAction() !== null}
                onPress={() => {
                  void run("open");
                }}
              />
              <GlassButton
                testID="video-viewer-save"
                icon="download"
                label="Lưu về máy"
                tooltip="Lưu về máy"
                disabled={!item() || !hasPlayableFile() || busyAction() !== null}
                onPress={() => {
                  void run("save");
                }}
              />
              <GlassButton testID="video-viewer-close" icon="x" label="Đóng" tooltip="Đóng (Esc)" onPress={handleClose} />
            </View>
          </View>

          {/* Stage: the whole remaining window. A press on the video toggles play; on the empty dark area it closes. */}
          <Base
            testID="video-viewer-stage"
            accessibilityLabel="Vùng xem video"
            onPress={handleClose}
            class="relative min-h-0 flex-1 items-center justify-center cursor-default"
          >
            <If when={isReady()}>
              <Video
                testID="video-viewer-player"
                ref={(r: VideoRef) => {
                  video = r;
                }}
                src={props.src()}
                poster={item()?.posterUrl ?? undefined}
                paused={paused()}
                muted={muted()}
                volume={effectiveVolume()}
                progressUpdateInterval={250}
                style={{ width: "100%", height: "100%", objectFit: "contain" }}
                onLoad={(e: { duration: number }) => {
                  buffering.set(false);
                  if (Number.isFinite(e.duration) && e.duration > 0) durationS.set(e.duration);
                }}
                onProgress={(e: { currentTime: number; duration: number }) => {
                  if (scrubbing() === null) currentTime.set(e.currentTime);
                  if (durationS() <= 0 && e.duration > 0) durationS.set(e.duration);
                }}
                onBuffer={({ isBuffering }: { isBuffering: boolean }) => {
                  buffering.set(Boolean(isBuffering));
                }}
                onEnd={() => {
                  buffering.set(false);
                  ended.set(true);
                  paused.set(true);
                }}
                onError={(e: { message?: string; code?: string }) => {
                  buffering.set(false);
                  playbackError.set(
                    e.code === "ERR_ACCESS_DENIED"
                      ? "Ứng dụng chưa được phép phát tệp này. Hãy mở bằng trình phát hệ thống."
                      : isStreaming()
                        ? "Không thể phát trực tuyến video này trong ứng dụng. Hãy bấm Thử lại hoặc mở bằng trình phát hệ thống."
                        : "Không phát được video này trong ứng dụng. Hãy mở bằng trình phát hệ thống.",
                  );
                }}
              />
              {/* A press on the picture toggles play/pause (its own pressable, so it never closes the viewer). */}
              <Base
                testID="video-viewer-surface"
                accessibilityLabel={paused() ? "Phát video" : "Tạm dừng video"}
                onPress={togglePlay}
                class="absolute inset-0 items-center justify-center gap-3 cursor-pointer"
              >
                <If when={paused()}>
                  <View
                    testID="video-viewer-paused-badge"
                    class="h-16 w-16 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass"
                  >
                    <Icon name="play" size={28} class="tint-lightbox-ink" />
                  </View>
                </If>
                <If when={buffering()}>
                  <View
                    testID="video-viewer-buffering"
                    class="flex-row items-center gap-2 rounded-full border border-lightbox-edge bg-lightbox-glass px-3.5 py-1.5"
                    style={GLASS_HUD_STYLE}
                  >
                    <Icon name="refresh-cw" size={13} class="tint-lightbox-ink" />
                    <Text class="select-none text-xs font-medium text-lightbox-ink">Đang đệm video…</Text>
                  </View>
                </If>
              </Base>
            </If>

            <If when={!isReady() && !isError()}>
              <View testID="video-viewer-loading" class="items-center gap-3">
                <If when={(item()?.posterUrl ?? "") !== ""}>
                  <Image
                    src={item()?.posterUrl ?? ""}
                    style={{ width: 240, height: 240, objectFit: "contain" }}
                    class="rounded-[12px] opacity-70"
                  />
                </If>
                <Text class="select-none text-[13px] text-lightbox-ink-muted">
                  {isLoading() ? "Đang tải video…" : "Đang chuẩn bị video…"}
                </Text>
              </View>
            </If>

            <If when={isError()}>
              <View
                testID="video-viewer-error"
                class="max-w-[420px] items-center gap-3 rounded-[14px] border border-lightbox-edge bg-lightbox-glass px-5 py-4"
                style={GLASS_HUD_STYLE}
              >
                <Icon name="triangle-alert" size={22} class="tint-lightbox-ink" />
                <Text class="select-text text-center text-[13px] leading-[1.45] text-lightbox-ink">{shownError()}</Text>
                <If when={(item()?.blockedReason ?? "") === ""}>
                <View class="flex-row items-center gap-2">
                  <Base
                    testID="video-viewer-retry"
                    accessibilityLabel="Thử tải lại video"
                    onPress={() => {
                      playbackError.set(null);
                      props.onRetry();
                    }}
                    class={`h-8 flex-row items-center gap-1.5 rounded-full border border-lightbox-edge px-3 cursor-pointer transition duration-150 ease-out hover:bg-lightbox-glass-hover ${FOCUS}`}
                  >
                    <Icon name="refresh-cw" size={14} class="tint-lightbox-ink" />
                    <Text class="select-none text-xs font-medium text-lightbox-ink">Thử lại</Text>
                  </Base>
                  <If when={playbackError() !== null && props.status() === "ready" && props.src() !== ""}>
                    <Base
                      testID="video-viewer-open-fallback"
                      accessibilityLabel="Mở bằng trình phát hệ thống"
                      onPress={() => {
                        void run("open");
                      }}
                      class={`h-8 flex-row items-center gap-1.5 rounded-full border border-lightbox-edge px-3 cursor-pointer transition duration-150 ease-out hover:bg-lightbox-glass-hover ${FOCUS}`}
                    >
                      <Icon name="external-link" size={14} class="tint-lightbox-ink" />
                      <Text class="select-none text-xs font-medium text-lightbox-ink">Mở bằng trình phát khác</Text>
                    </Base>
                  </If>
                </View>
                </If>
              </View>
            </If>
          </Base>

          {/* Playback controls: play/pause, time, seek bar, mute + volume. Disabled until the file is playable. */}
          <View class="shrink-0 items-center px-4 pt-1 pb-4">
            <View
              testID="video-viewer-controls"
              class="w-full max-w-[760px] flex-row items-center gap-3 rounded-full border border-lightbox-edge bg-lightbox-glass px-3 py-1.5"
              style={GLASS_HUD_STYLE}
            >
              <GlassButton
                testID="video-viewer-play"
                icon={ended() ? "rotate-ccw" : paused() ? "play" : "pause"}
                label={ended() ? "Phát lại" : paused() ? "Phát" : "Tạm dừng"}
                tooltip={ended() ? "Phát lại (Space)" : paused() ? "Phát (Space)" : "Tạm dừng (Space)"}
                disabled={!isReady()}
                onPress={togglePlay}
              />
              <Text testID="video-viewer-time" class="w-[92px] shrink-0 select-none text-xs text-lightbox-ink tabular-nums">
                {timeLabel()}
              </Text>
              <Slider
                testID="video-viewer-seek"
                accessibilityLabel="Tua video"
                value={Math.min(shownTime(), Math.max(total(), 1))}
                min={0}
                max={Math.max(total(), 1)}
                step={0}
                disabled={!isReady() || total() <= 0}
                onChange={({ value }: { value: number | [number, number] }) => scrubbing.set(value as number)}
                onChangeEnd={({ value }: { value: number | [number, number] }) => {
                  seekTo(value as number);
                  scrubbing.set(null);
                }}
                class="min-w-0 flex-1"
                trackClass={SLIDER_TRACK}
                indicatorClass={SLIDER_INDICATOR}
                rangeClass={SLIDER_RANGE}
                thumbClass={SLIDER_THUMB}
              />
              <GlassButton
                testID="video-viewer-mute"
                icon={effectiveVolume() === 0 ? "volume-x" : "volume-2"}
                label={effectiveVolume() === 0 ? "Bật tiếng" : "Tắt tiếng"}
                tooltip={effectiveVolume() === 0 ? "Bật tiếng (M)" : "Tắt tiếng (M)"}
                disabled={!isReady()}
                onPress={toggleMute}
              />
              <Slider
                testID="video-viewer-volume"
                accessibilityLabel="Âm lượng"
                value={effectiveVolume()}
                min={0}
                max={1}
                step={0.05}
                disabled={!isReady()}
                onChange={({ value }: { value: number | [number, number] }) => setVolume(value as number)}
                class="w-[88px] shrink-0"
                trackClass={SLIDER_TRACK}
                indicatorClass={SLIDER_INDICATOR}
                rangeClass={SLIDER_RANGE}
                thumbClass={SLIDER_THUMB}
              />
            </View>
          </View>
        </View>
      </If>
    </Dialog>
  );
}
