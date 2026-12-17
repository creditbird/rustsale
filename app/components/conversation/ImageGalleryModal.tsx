import { cleanup, effect, Image, keymap, reduceMotion, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Button as Base, Dialog } from "nsh/base";
import { currentWindow, isAvailable, type WindowMode, type WindowRef } from "nsh/desktop";
import { FOCUS, Icon, Tooltip, type IconName } from "../../ui";
import { hhmm } from "../../stores/format";
import { stepMatchIndex, type GalleryImageItem } from "../../stores/conversationAdv";

export interface ImageGalleryModalProps {
  open: () => boolean;
  images: () => GalleryImageItem[];
  activeIndex: () => number;
  onChangeIndex: (index: number) => void;
  onClose: () => void;
  onSaveImage: (item: GalleryImageItem) => Promise<void> | void;
  onOpenImageFile: (item: GalleryImageItem) => Promise<void> | void;
  onEnsureMedia?: (attachmentId: number) => void;
}

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 5;
export const ZOOM_STEP = 0.25;
/** Fallback fit box (points) while the stage has not been laid out yet (headless tests, first frame). */
export const BASE_WIDTH = 1280;
export const BASE_HEIGHT = 800;
/** Breathing room between the fitted image and the stage edge. */
export const GALLERY_STAGE_PADDING = 24;
export const GALLERY_DRAG_THRESHOLD_PX = 4;
export const GALLERY_THUMB_WIDTH = 52;
export const GALLERY_THUMB_GAP = 8;

export function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value * 100) / 100));
}

/**
 * Clamps a 2D pan offset `(x, y)` to the visible overflow of the zoomed image inside the stage.
 * `baseWidth`/`baseHeight` are the painted size of the image at 100% (its `contain` box, already swapped for
 * 90°/270° rotation); the viewport is the stage. Always returns `{ x: 0, y: 0 }` when `zoom <= 1`.
 */
export function clampPanOffset(
  x: number,
  y: number,
  zoom: number,
  stageWidth: number,
  stageHeight: number,
  baseWidth = BASE_WIDTH,
  baseHeight = BASE_HEIGHT,
): { x: number; y: number } {
  if (!Number.isFinite(zoom) || zoom <= 1) return { x: 0, y: 0 };
  const safeBaseW = baseWidth > 0 ? baseWidth : BASE_WIDTH;
  const safeBaseH = baseHeight > 0 ? baseHeight : BASE_HEIGHT;
  const vpW = stageWidth > 0 ? stageWidth : safeBaseW;
  const vpH = stageHeight > 0 ? stageHeight : safeBaseH;
  const maxPanX = Math.max(0, Math.round((safeBaseW * zoom - vpW) / 2));
  const maxPanY = Math.max(0, Math.round((safeBaseH * zoom - vpH) / 2));
  const cx = Number.isFinite(x) ? Math.round(Math.max(-maxPanX, Math.min(maxPanX, x))) : 0;
  const cy = Number.isFinite(y) ? Math.round(Math.max(-maxPanY, Math.min(maxPanY, y))) : 0;
  // `+ 0` folds -0 (from rounding a tiny negative) into 0 so callers compare with `toBe(0)`.
  return { x: cx + 0, y: cy + 0 };
}

export interface GalleryNaturalSize {
  width: number;
  height: number;
}

/** 90° and 270° swap the image's horizontal and vertical extents. */
export function rotationSwapsAxes(rotationDeg: number): boolean {
  const norm = ((Math.round(rotationDeg / 90) % 4) + 4) % 4;
  return norm === 1 || norm === 3;
}

/**
 * The painted `contain` box of an image at 100%: the natural aspect ratio scaled to the largest size that fits
 * the `fitWidth` x `fitHeight` box (axes swapped for 90°/270° rotation). Without a natural size the fit box itself.
 */
export function computeContainBox(
  natural: GalleryNaturalSize | null,
  fitWidth: number,
  fitHeight: number,
  rotationDeg = 0,
): { width: number; height: number } {
  const fw = Math.max(1, fitWidth);
  const fh = Math.max(1, fitHeight);
  if (!natural || !(natural.width > 0) || !(natural.height > 0)) return { width: fw, height: fh };
  const swap = rotationSwapsAxes(rotationDeg);
  const nw = swap ? natural.height : natural.width;
  const nh = swap ? natural.width : natural.height;
  const scale = Math.min(fw / nw, fh / nh);
  return { width: Math.max(1, Math.round(nw * scale)), height: Math.max(1, Math.round(nh * scale)) };
}

/**
 * Computes the horizontal scroll offset needed to keep the active thumbnail centered in the thumbnail strip,
 * clamped to `[0, maxScroll]` so overflowing albums (e.g. 23 photos) stay smoothly in view on ArrowLeft/ArrowRight.
 */
export function computeThumbScrollOffset(
  activeIndex: number,
  total: number,
  viewportWidth: number,
  thumbWidth = GALLERY_THUMB_WIDTH,
  gap = GALLERY_THUMB_GAP,
): number {
  if (total <= 1 || viewportWidth <= 0 || thumbWidth <= 0) return 0;
  const safeGap = Math.max(0, gap);
  const stride = thumbWidth + safeGap;
  const contentWidth = total * thumbWidth + Math.max(0, total - 1) * safeGap;
  const maxScroll = Math.max(0, contentWidth - viewportWidth);
  if (maxScroll === 0) return 0;
  const idx = Math.max(0, Math.min(total - 1, Math.floor(activeIndex)));
  const ideal = idx * stride - viewportWidth / 2 + thumbWidth / 2;
  return Math.round(Math.max(0, Math.min(maxScroll, ideal)));
}

/**
 * Returns unique positive attachment IDs needing `onEnsureMedia` for the active slide and its
 * immediate neighbors (`safeIndex - 1` and `safeIndex + 1`) when their `src` is still empty.
 */
export function galleryPreloadTargets(images: GalleryImageItem[], activeIndex: number): number[] {
  const len = images.length;
  if (len === 0) return [];
  const idx = stepMatchIndex(activeIndex, 0, len);
  const candidates = [images[idx], idx - 1 >= 0 ? images[idx - 1] : null, idx + 1 < len ? images[idx + 1] : null];
  const ids: number[] = [];
  for (const item of candidates) {
    if (!item || item.src !== "") continue;
    if (typeof item.attachmentId !== "number" || item.attachmentId <= 0) continue;
    if (!ids.includes(item.attachmentId)) ids.push(item.attachmentId);
  }
  return ids;
}

interface GlassButtonProps {
  testID: string;
  icon: IconName;
  label: string;
  tooltip: string;
  onPress: () => void;
  disabled?: boolean;
  round?: boolean;
  class?: string;
}

/** A lightbox control on the dark glass: round or pill hit target, hover lift, Vietnamese tooltip. */
function GlassButton(props: GlassButtonProps) {
  return (
    <Base
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={<Tooltip text={props.tooltip} placement="bottom" delay={250} />}
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={`h-9 w-9 shrink-0 items-center justify-center rounded-full cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] disabled:active:scale-100 disabled:opacity-40 ${FOCUS} ${props.class ?? ""}`}
    >
      <Icon name={props.icon} size={18} class="tint-lightbox-ink" />
    </Base>
  );
}

/**
 * Fullscreen Telegram/Discord-style lightbox for browsing the images of the open conversation.
 * A `<Dialog presentation="fullScreen">` covers the whole window with a dark scrim: floating glass top bar
 * (counter, file name, zoom 50%..500%, rotate, OS fullscreen, open, save, close), round prev/next buttons,
 * a floating thumbnail filmstrip, wheel/keyboard zoom, 2D drag pan when zoomed, click-to-toggle 100%/200%
 * and click-on-the-dark-area to close. The image is fitted by its natural aspect ratio into the whole stage.
 */
export function ImageGalleryModal(props: ImageGalleryModalProps) {
  const imageError = signal(false);
  const busyAction = signal<"save" | "open" | null>(null);
  const zoom = signal(1);
  const rotationDeg = signal(0);
  const panOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDragging = signal(false);
  const stageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
  const naturalSize = signal<GalleryNaturalSize | null>(null);
  const imageShown = signal(false);
  const isOsFullscreen = signal(false);
  const thumbViewportW = signal(0);
  const thumbScrollX = signal(0);

  // `currentWindow()` throws outside a component body and `isAvailable` is false off the desktops / headless.
  let win: WindowRef | null = null;
  try {
    win = isAvailable ? currentWindow() : null;
  } catch {
    win = null;
  }
  let savedWindowMode: WindowMode | null = null;

  let thumbScrollRef: ScrollRef | null = null;
  let pointerActive = false;
  let startPageX = 0;
  let startPageY = 0;
  let startPanX = 0;
  let startPanY = 0;
  let maxDragDistance = 0;
  let suppressNextClick = false;

  const safeIndex = () => stepMatchIndex(props.activeIndex(), 0, props.images().length);
  const current = (): GalleryImageItem | null => props.images()[safeIndex()] ?? null;
  const total = () => props.images().length;
  const isLoaded = () => {
    const cur = current();
    return cur !== null && cur.src !== "";
  };
  const isLoading = () => {
    const cur = current();
    return cur !== null && cur.src === "";
  };

  // The fit box is the whole stage minus a small margin; before the first layout it is the 1280x800 fallback.
  const fitWidth = () => {
    const w = stageSize().width;
    return w > 0 ? Math.max(1, Math.floor(w) - GALLERY_STAGE_PADDING) : BASE_WIDTH;
  };
  const fitHeight = () => {
    const h = stageSize().height;
    return h > 0 ? Math.max(1, Math.floor(h) - GALLERY_STAGE_PADDING) : BASE_HEIGHT;
  };
  const stageWidth = () => (stageSize().width > 0 ? stageSize().width : fitWidth() + GALLERY_STAGE_PADDING);
  const stageHeight = () => (stageSize().height > 0 ? stageSize().height : fitHeight() + GALLERY_STAGE_PADDING);

  /** The painted box of the image at 100% (its natural aspect `contain`ed in the stage, rotation applied). */
  const containBox = () => computeContainBox(naturalSize(), fitWidth(), fitHeight(), rotationDeg());
  /** The layout box of the `<Image>` itself: swapped for 90°/270° because the CSS rotation turns it afterwards. */
  const layoutBox = () => {
    const box = containBox();
    const z = zoom();
    const w = Math.round(box.width * z);
    const h = Math.round(box.height * z);
    return rotationSwapsAxes(rotationDeg()) ? { width: h, height: w } : { width: w, height: h };
  };

  const clampPan = (x: number, y: number, z: number) => {
    const box = containBox();
    return clampPanOffset(x, y, z, stageWidth(), stageHeight(), box.width, box.height);
  };

  const resetPan = () => {
    pointerActive = false;
    maxDragDistance = 0;
    isDragging.set(false);
    panOffset.set({ x: 0, y: 0 });
  };

  const applyZoom = (nextZoom: number) => {
    const clamped = clampZoom(nextZoom);
    zoom.set(clamped);
    if (clamped <= 1) {
      resetPan();
    } else {
      const curPan = panOffset();
      panOffset.set(clampPan(curPan.x, curPan.y, clamped));
    }
  };

  // --- OS fullscreen (F): remember the previous window mode and restore it on every close path. ---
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

  let lastSlideKey: string | null = null;
  let wasOpen = false;
  const requestedAttachments = new Set<number>();

  // Reset zoom, pan, rotation & error on open or slide change; ensure current + neighbor media.
  effect(() => {
    const open = props.open();
    if (!open) {
      wasOpen = false;
      lastSlideKey = null;
      requestedAttachments.clear();
      suppressNextClick = false;
      resetPan();
      zoom.set(1);
      rotationDeg.set(0);
      naturalSize.set(null);
      imageShown.set(false);
      leaveOsFullscreen();
      return;
    }
    const list = props.images();
    const idx = safeIndex();
    const cur = list[idx] ?? null;
    const slideKey = cur?.key ?? null;

    if (!wasOpen || slideKey !== lastSlideKey) {
      zoom.set(1);
      rotationDeg.set(0);
      naturalSize.set(null);
      imageShown.set(false);
      suppressNextClick = false;
      resetPan();
      imageError.set(false);
      wasOpen = true;
      lastSlideKey = slideKey;
    }

    // Track current src so switching from "" -> data URL clears any stale error flag.
    if (cur && cur.src !== "") {
      imageError.set(false);
    }

    // Clear loaded IDs from `requestedAttachments` so if an image is later evicted by LRU-24
    // and the user navigates back to it, it smoothly re-fetches on demand.
    for (const item of list) {
      if (item.src !== "" && typeof item.attachmentId === "number") {
        requestedAttachments.delete(item.attachmentId);
      }
    }

    for (const attId of galleryPreloadTargets(list, idx)) {
      if (!requestedAttachments.has(attId)) {
        requestedAttachments.add(attId);
        props.onEnsureMedia?.(attId);
      }
    }
  });

  // The fade-in normally ends on the image's onLoad; this guard shows it anyway if no load event arrives.
  effect(() => {
    if (!props.open() || !isLoaded() || imageShown()) return;
    const timer = setTimeout(() => imageShown.set(true), 350);
    return () => clearTimeout(timer);
  });

  // Auto-scroll overflowing horizontal thumbnail strip to keep active slide centered in view.
  effect(() => {
    if (!props.open()) return;
    const count = total();
    const idx = safeIndex();
    const vpW = thumbViewportW();
    if (count <= 1) {
      thumbScrollX.set(0);
      return;
    }
    const effectiveViewport = vpW > 0 ? vpW : 960;
    const targetX = computeThumbScrollOffset(idx, count, effectiveViewport);
    thumbScrollX.set(targetX);
    thumbScrollRef?.scrollTo({ x: targetX, animated: true });
  });

  const goPrev = () => {
    if (total() <= 1) return;
    props.onChangeIndex(stepMatchIndex(safeIndex(), -1, total()));
  };

  const goNext = () => {
    if (total() <= 1) return;
    props.onChangeIndex(stepMatchIndex(safeIndex(), 1, total()));
  };

  const zoomIn = () => {
    if (!isLoaded()) return;
    applyZoom(zoom() + ZOOM_STEP);
  };

  const zoomOut = () => {
    if (!isLoaded()) return;
    applyZoom(zoom() - ZOOM_STEP);
  };

  const zoomReset = () => {
    applyZoom(1);
  };

  const toggleZoom = () => {
    if (!isLoaded()) return;
    applyZoom(zoom() > 1 ? 1 : 2);
  };

  /** Rotates 90° clockwise (0 → 90 → 180 → 270 → 0); the pan is re-clamped to the new painted box. */
  const rotate = () => {
    if (!isLoaded()) return;
    rotationDeg.set((rotationDeg() + 90) % 360);
    applyZoom(zoom());
  };

  const beginDrag = (pageX: number, pageY: number) => {
    suppressNextClick = false;
    maxDragDistance = 0;
    if (zoom() <= 1 || !isLoaded()) {
      pointerActive = false;
      isDragging.set(false);
      return;
    }
    pointerActive = true;
    startPageX = pageX;
    startPageY = pageY;
    const cur = panOffset();
    startPanX = cur.x;
    startPanY = cur.y;
  };

  const updateDrag = (pageX: number, pageY: number) => {
    if (zoom() <= 1 || !isLoaded()) return;
    if (!pointerActive) {
      beginDrag(pageX, pageY);
      return;
    }
    const dx = pageX - startPageX;
    const dy = pageY - startPageY;
    const dist = Math.hypot(dx, dy);
    if (dist > maxDragDistance) maxDragDistance = dist;
    if (maxDragDistance >= GALLERY_DRAG_THRESHOLD_PX) {
      suppressNextClick = true;
      if (!isDragging()) isDragging.set(true);
      panOffset.set(clampPan(startPanX + dx, startPanY + dy, zoom()));
    }
  };

  const endDrag = () => {
    pointerActive = false;
    if (isDragging()) isDragging.set(false);
  };

  /** A press on the image body toggles 100% <-> 200%; it never closes the lightbox (the image is the innermost pressable). */
  const handleImagePress = () => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    toggleZoom();
  };

  /** A press on the empty dark area closes, unless it was the end of a drag. */
  const handleStagePress = () => {
    if (suppressNextClick || maxDragDistance >= GALLERY_DRAG_THRESHOLD_PX) {
      suppressNextClick = false;
      maxDragDistance = 0;
      return;
    }
    handleClose();
  };

  const handleWheel = (e: { delta: { x: number; y: number } }) => {
    if (!isLoaded()) return;
    if (!e.delta || e.delta.y === 0) return;
    const step = e.delta.y < 0 ? ZOOM_STEP : -ZOOM_STEP;
    applyZoom(zoom() + step);
  };

  // Keyboard shortcuts while the lightbox is open: ArrowLeft, ArrowRight, +/=, -, 0, R (rotate), F (OS fullscreen).
  effect(() => {
    if (!props.open()) return;
    const unbind = keymap.bind(
      {
        left: goPrev,
        right: goNext,
        plus: zoomIn,
        "shift+plus": zoomIn,
        minus: zoomOut,
        "0": zoomReset,
        r: rotate,
        f: toggleOsFullscreen,
      },
      { scope: "app", when: "notEditing" },
    );
    return () => {
      unbind();
    };
  });

  const runSave = async () => {
    const cur = current();
    if (!cur || busyAction() !== null) return;
    busyAction.set("save");
    try {
      await props.onSaveImage(cur);
    } finally {
      busyAction.set(null);
    }
  };

  const runOpen = async () => {
    const cur = current();
    if (!cur || busyAction() !== null) return;
    busyAction.set("open");
    try {
      await props.onOpenImageFile(cur);
    } finally {
      busyAction.set(null);
    }
  };

  const zoomPercentLabel = () => `${Math.round(zoom() * 100)}%`;
  const motion = () => (reduceMotion() ? "" : "transition duration-200 ease-out");

  return (
    <Dialog
      testID="image-gallery-modal"
      open={props.open()}
      presentation="fullScreen"
      animation="fade"
      accessibilityLabel={current()?.fileName || "Xem ảnh"}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => {
        if (!e.open) handleClose();
      }}
      class="h-full w-full flex-1 flex-col bg-lightbox-backdrop"
    >
      <View class="h-full w-full min-h-0 flex-1 flex-col">
        {/* Floating glass top bar: counter + name on the left, zoom / rotate / fullscreen / actions on the right. */}
        <View class="shrink-0 flex-row items-center justify-between gap-3 px-4 pt-3 pb-1">
          <View class="min-w-0 flex-1 flex-row items-center gap-3">
            <View class="shrink-0 rounded-full border border-lightbox-edge bg-lightbox-glass px-3 py-1.5">
              <Text testID="gallery-counter" class="select-none text-xs font-semibold text-lightbox-ink tabular-nums">
                {total() > 0 ? `${safeIndex() + 1} / ${total()}` : "0 / 0"}
              </Text>
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <View class="min-w-0 flex-row items-center gap-2">
                <Text testID="gallery-file-name" class="min-w-0 shrink truncate text-[13px] font-medium text-lightbox-ink">
                  {current()?.fileName ?? ""}
                </Text>
                <If when={(current()?.timestamp ?? "") !== ""}>
                  <Text class="shrink-0 select-none text-xs text-lightbox-ink-muted tabular-nums">
                    {hhmm(current()?.timestamp ?? "")}
                  </Text>
                </If>
              </View>
              <If when={(current()?.caption ?? "") !== ""}>
                <Text class="min-w-0 truncate text-xs text-lightbox-ink-muted">{current()?.caption ?? ""}</Text>
              </If>
            </View>
          </View>

          <View
            testID="gallery-toolbar"
            class="shrink-0 flex-row items-center gap-0.5 rounded-full border border-lightbox-edge bg-lightbox-glass p-1"
          >
            <GlassButton
              testID="gallery-zoom-out"
              icon="zoom-out"
              label="Thu nhỏ"
              tooltip="Thu nhỏ (-)"
              disabled={!isLoaded() || zoom() <= ZOOM_MIN}
              onPress={zoomOut}
            />
            <Base
              testID="gallery-zoom-reset"
              accessibilityLabel="Đặt lại thu phóng vừa khung"
              tooltip={<Tooltip text="Vừa khung (0)" placement="bottom" delay={250} />}
              disabled={!isLoaded()}
              onPress={zoomReset}
              class={`h-9 min-w-[112px] flex-row items-center justify-center gap-1.5 rounded-full px-2.5 cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover disabled:opacity-40 ${FOCUS}`}
            >
              <Icon name="maximize-2" size={13} class="tint-lightbox-ink-muted" />
              <Text testID="gallery-zoom-level" class="select-none text-xs font-medium text-lightbox-ink tabular-nums">
                {zoom() === 1 ? "100% · Vừa khung" : zoomPercentLabel()}
              </Text>
            </Base>
            <GlassButton
              testID="gallery-zoom-in"
              icon="zoom-in"
              label="Phóng to"
              tooltip="Phóng to (+)"
              disabled={!isLoaded() || zoom() >= ZOOM_MAX}
              onPress={zoomIn}
            />
            <View class="mx-1 h-5 w-px bg-lightbox-edge" />
            <GlassButton
              testID="gallery-rotate-btn"
              icon="rotate-cw"
              label="Xoay ảnh 90 độ"
              tooltip="Xoay 90° (R)"
              disabled={!isLoaded()}
              onPress={rotate}
            />
            <If when={win !== null}>
              <GlassButton
                testID="gallery-fullscreen-btn"
                icon={isOsFullscreen() ? "minimize" : "maximize"}
                label={isOsFullscreen() ? "Thoát toàn màn hình" : "Toàn màn hình"}
                tooltip={isOsFullscreen() ? "Thoát toàn màn hình (F)" : "Toàn màn hình (F)"}
                onPress={toggleOsFullscreen}
              />
            </If>
            <View class="mx-1 h-5 w-px bg-lightbox-edge" />
            <GlassButton
              testID="gallery-open-btn"
              icon="folder-open"
              label="Mở tệp"
              tooltip="Mở tệp"
              disabled={!current() || busyAction() !== null}
              onPress={() => { void runOpen(); }}
            />
            <GlassButton
              testID="gallery-save-btn"
              icon="download"
              label="Lưu về máy"
              tooltip="Lưu về máy"
              disabled={!current() || busyAction() !== null}
              onPress={() => { void runSave(); }}
            />
            <GlassButton
              testID="gallery-close-btn"
              icon="x"
              label="Đóng"
              tooltip="Đóng (Esc)"
              onPress={handleClose}
            />
          </View>
        </View>

        {/* Stage: the whole remaining window. A press on the empty dark area closes; the image is its own pressable. */}
        <View
          testID="gallery-pan-stage"
          accessibilityLabel="Vùng xem ảnh có thể kéo"
          accessibilityValue={{ text: `${panOffset().x},${panOffset().y}` }}
          onLayout={({ bounds }) => {
            if (bounds.size.width > 0 && bounds.size.height > 0) {
              stageSize.set({ width: bounds.size.width, height: bounds.size.height });
            }
          }}
          onWheel={handleWheel}
          onPressDown={(e) => beginDrag(e.pagePosition.x, e.pagePosition.y)}
          onPress={handleStagePress}
          onMouseMove={(e) => {
            if (e.pressedButton === "left") {
              updateDrag(e.pagePosition.x, e.pagePosition.y);
            } else if (pointerActive) {
              endDrag();
            }
          }}
          onMouseUp={endDrag}
          onPressUp={endDrag}
          onMouseLeave={endDrag}
          onTouchStart={(e) => beginDrag(e.pageX, e.pageY)}
          onTouchMove={(e) => updateDrag(e.pageX, e.pageY)}
          onTouchEnd={endDrag}
          onTouchCancel={endDrag}
          class={`relative min-h-0 w-full flex-1 items-center justify-center overflow-hidden ${
            zoom() > 1 ? (isDragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-default"
          }`}
        >
          <If when={isLoading()}>
            <View testID="gallery-image-loading" class="items-center gap-2 py-8">
              <Icon name="image" size={28} class="tint-lightbox-ink-muted" />
              <Text class="select-none text-[13px] text-lightbox-ink-muted">Đang tải ảnh…</Text>
            </View>
          </If>

          <If when={isLoaded() && !imageError()}>
            <View
              testID="gallery-pan-transform"
              style={{ translate: [panOffset().x, panOffset().y] }}
              class="items-center justify-center"
            >
              <View
                testID="gallery-rotate-layer"
                accessibilityValue={{ text: String(rotationDeg()) }}
                style={{ rotate: `${rotationDeg()}deg` }}
                class={`items-center justify-center ${motion()}`}
              >
                <Each
                  of={current() && current()!.src !== "" ? [current()!] : []}
                  key={(img) => `${img.key}:${img.src}`}
                >
                  {(img) => (
                    <Image
                      testID="gallery-active-image"
                      src={img().src}
                      accessibilityLabel={img().fileName || "Ảnh đang xem"}
                      onLoad={({ size }) => {
                        if (size.width > 0 && size.height > 0) {
                          naturalSize.set({ width: size.width, height: size.height });
                          applyZoom(zoom());
                        }
                        imageShown.set(true);
                      }}
                      onPressDown={(e) => beginDrag(e.pagePosition.x, e.pagePosition.y)}
                      onPressUp={endDrag}
                      onPress={handleImagePress}
                      style={{
                        width: layoutBox().width,
                        height: layoutBox().height,
                        objectFit: "contain",
                        opacity: imageShown() ? 1 : 0,
                        scale: imageShown() ? 1 : 0.97,
                      }}
                      class={`rounded-[6px] ${motion()} ${
                        zoom() > 1 ? (isDragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-pointer"
                      }`}
                      onError={() => imageError.set(true)}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>

          <If when={current() === null || (isLoaded() && imageError())}>
            <View testID="gallery-image-error" class="items-center gap-2 py-8">
              <Icon name="image" size={28} class="tint-lightbox-ink-muted" />
              <Text class="select-none text-[13px] text-lightbox-ink-muted">Không thể hiển thị ảnh này.</Text>
            </View>
          </If>

          {/* Round floating prev / next at the stage edges. */}
          <View class="absolute left-4 top-1/2 -mt-[22px]">
            <Base
              testID="gallery-prev-btn"
              accessibilityLabel="Ảnh trước"
              tooltip={<Tooltip text="Ảnh trước (←)" placement="right" delay={250} />}
              disabled={total() <= 1}
              onPress={goPrev}
              class={`h-11 w-11 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] disabled:active:scale-100 disabled:opacity-30 ${FOCUS}`}
            >
              <Icon name="chevron-left" size={22} class="tint-lightbox-ink" />
            </Base>
          </View>
          <View class="absolute right-4 top-1/2 -mt-[22px]">
            <Base
              testID="gallery-next-btn"
              accessibilityLabel="Ảnh tiếp"
              tooltip={<Tooltip text="Ảnh tiếp (→)" placement="left" delay={250} />}
              disabled={total() <= 1}
              onPress={goNext}
              class={`h-11 w-11 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] disabled:active:scale-100 disabled:opacity-30 ${FOCUS}`}
            >
              <Icon name="chevron-right" size={22} class="tint-lightbox-ink" />
            </Base>
          </View>
        </View>

        {/* Floating glass filmstrip: centered pill, 52px thumbs, the active one outlined, auto-centered. */}
        <If when={total() > 1}>
          <View class="shrink-0 items-center px-4 pt-1 pb-4">
            <View class="max-w-full rounded-2xl border border-lightbox-edge bg-lightbox-glass p-1.5">
              <Scroll
                ref={(r) => {
                  thumbScrollRef = r;
                }}
                testID="gallery-thumb-scroll"
                accessibilityLabel="Danh sách ảnh thu nhỏ"
                accessibilityValue={{ text: String(thumbScrollX()) }}
                horizontal
                onLayout={({ bounds }) => {
                  if (bounds.size.width > 0) thumbViewportW.set(bounds.size.width);
                }}
                class="max-h-[60px] max-w-[880px]"
              >
                <View class="flex-row items-center gap-2">
                  <Each of={props.images()} key={(img) => `${img.key}:${img.src}`}>
                    {(img, idx) => (
                      <Base
                        testID={`gallery-thumb-${idx()}`}
                        accessibilityLabel={img().fileName || `Ảnh ${idx() + 1}`}
                        onPress={() => props.onChangeIndex(idx())}
                        class={`h-[52px] w-[52px] shrink-0 overflow-hidden rounded-[10px] border-2 cursor-pointer disabled:cursor-default transition duration-150 ease-out ${FOCUS} ${safeIndex() === idx() ? "border-lightbox-ink opacity-100" : "border-transparent opacity-60 hover:opacity-100"}`}
                      >
                        <If when={img().src !== ""}>
                          <Image
                            src={img().src}
                            style={{ width: 48, height: 48, objectFit: "cover" }}
                            class="rounded-[7px]"
                          />
                        </If>
                        <If when={img().src === ""}>
                          <View class="h-12 w-12 items-center justify-center rounded-[7px] bg-lightbox-glass-hover">
                            <Icon name="image" size={16} class="tint-lightbox-ink-muted" />
                          </View>
                        </If>
                      </Base>
                    )}
                  </Each>
                </View>
              </Scroll>
            </View>
          </View>
        </If>
      </View>
    </Dialog>
  );
}
