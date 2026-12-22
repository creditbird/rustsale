import { cleanup, effect, Image, keymap, reduceMotion, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Button as Base, Dialog } from "nsh/base";
import { currentWindow, isAvailable, type WindowMode, type WindowRef } from "nsh/desktop";
import { FOCUS, GLASS_HUD_STYLE, Icon, Tooltip, type IconName } from "../../ui";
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
  /** RS #554: returns a Vietnamese error message when full-media decryption/fetch failed for `attachmentId` (or `null` while loading). */
  mediaError?: (attachmentId: number) => string | null;
  /**
   * RS #454: asks for the <=320px filmstrip thumbnail of an image whose own thumbnail is the original
   * (`GalleryImageItem.thumbPending`). Only the cells within `GALLERY_THUMB_WINDOW` of the active slide are asked for;
   * the main slide never uses it (it loads the full image once, #451).
   */
  onEnsureThumb?: (attachmentId: number, localPath?: string | null) => void;
}

export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 5;
export const ZOOM_STEP = 0.25;
/** Fallback fit box (points) while the stage has not been laid out yet (headless tests, first frame). */
export const BASE_WIDTH = 1280;
export const BASE_HEIGHT = 800;
/** Breathing room between the fitted image and the stage edge. */
export const GALLERY_STAGE_PADDING = 24;
/** RS #451: the first stage layout of a dialog is committed once it stops changing (GTK4 reports it twice), so one decode. */
export const GALLERY_STAGE_SETTLE_MS = 80;
export const GALLERY_DRAG_THRESHOLD_PX = 4;
export const GALLERY_THUMB_WIDTH = 52;
export const GALLERY_THUMB_GAP = 8;
/**
 * The active `<Image>` is decoded ONCE at a fixed box no bigger than this (RS #414): NSH caches the decoded bitmap by
 * `(src, style.width x style.height)`, so the box never follows `onLoad`, zoom or rotation (those run on the GPU).
 */
export const GALLERY_MAX_DECODE_WIDTH = 1440;
export const GALLERY_MAX_DECODE_HEIGHT = 1080;
/** Filmstrip thumbnails `<Image>` are only mounted within this many slides of the active one (RS #414). */
export const GALLERY_THUMB_WINDOW = 8;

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
 * GPU factor that turns the fixed-box picture back into the stage after a 90°/270° turn: the painted `contain` rect
 * (unrotated) shows as `(painted.height, painted.width)`, scaled to fit `fitWidth x fitHeight`. `1` at 0°/180°.
 */
export function computeRotateFitScale(
  natural: GalleryNaturalSize | null,
  decodeWidth: number,
  decodeHeight: number,
  fitWidth: number,
  fitHeight: number,
  rotationDeg: number,
): number {
  if (!rotationSwapsAxes(rotationDeg)) return 1;
  const painted = computeContainBox(natural, decodeWidth, decodeHeight, 0);
  const fit = Math.min(Math.max(1, fitWidth) / painted.height, Math.max(1, fitHeight) / painted.width);
  return Number.isFinite(fit) && fit > 0 ? fit : 1;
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
 * The 48x48 filmstrip source: the small thumbnail when there is one, else the slide's own `src`. RS #454: while the
 * <=320px file of an "original used as thumbnail" image is pending it is `""` (placeholder), never the full image.
 */
export function thumbSrcOf(item: GalleryImageItem): string {
  if (item.thumbPending === true) return "";
  const t = item.thumbnailSrc;
  return typeof t === "string" && t !== "" ? t : item.src;
}

/**
 * A press on the active `<Image>` that lands outside the painted contain rect (the letterbox inside the fixed decode
 * box) counts as a press on the dark stage. Only when the natural size is known, the zoom is <= 100% and the press knows
 * its local position (`PressEvent.position`, transforms undone); otherwise it is a normal press on the photo.
 */
export function isPressOutsidePaintedImage(
  pos: { x: number; y: number } | undefined,
  natural: GalleryNaturalSize | null,
  zoomValue: number,
  decodeW: number,
  decodeH: number,
  painted: { width: number; height: number },
): boolean {
  if (!natural || zoomValue > 1 || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) return false;
  const left = (decodeW - painted.width) / 2;
  const top = (decodeH - painted.height) / 2;
  return pos.x < left || pos.x > left + painted.width || pos.y < top || pos.y > top + painted.height;
}

/**
 * Attachment IDs that need `onEnsureMedia`: ONLY the slide being viewed (RS #414 drops the idx-1 / idx+1 preload that
 * kept two extra full-size bitmaps alive). It needs media while its `src` is still empty, or while `needsFullMedia`
 * says it only has a thumbnail so far.
 */
export function galleryPreloadTargets(images: GalleryImageItem[], activeIndex: number): number[] {
  const len = images.length;
  if (len === 0) return [];
  const item = images[stepMatchIndex(activeIndex, 0, len)];
  if (!item) return [];
  if (typeof item.attachmentId !== "number" || item.attachmentId <= 0) return [];
  if (item.src !== "" && item.needsFullMedia !== true) return [];
  return [item.attachmentId];
}

export interface GlassButtonProps {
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
export function GlassButton(props: GlassButtonProps) {
  return (
    <Base
      testID={props.testID}
      accessibilityLabel={props.label}
      tooltip={<Tooltip text={props.tooltip} placement="bottom" delay={180} />}
      disabled={props.disabled}
      onPress={() => props.onPress()}
      class={`h-9 w-9 shrink-0 items-center justify-center rounded-full cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] motion-reduce:active:scale-100 disabled:active:scale-100 disabled:opacity-40 ${FOCUS} ${props.class ?? ""}`}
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
  // Headless/first-frame guard: `<Image>` waits for the first `onLayout` (one decode at the final box) but never forever.
  const stageFallback = signal(false);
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

  let settleTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingStage: { width: number; height: number } | null = null;
  cleanup(() => {
    if (settleTimer !== null) clearTimeout(settleTimer);
    settleTimer = null;
  });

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
  const activeFetchError = (): string | null => {
    const cur = current();
    if (cur === null || cur.src !== "" || typeof cur.attachmentId !== "number" || cur.attachmentId <= 0) return null;
    return props.mediaError?.(cur.attachmentId) ?? null;
  };
  const isLoaded = () => {
    const cur = current();
    return cur !== null && cur.src !== "";
  };
  const isUnfetchable = () => {
    const cur = current();
    return cur !== null && cur.src === "" && (typeof cur.attachmentId !== "number" || cur.attachmentId <= 0);
  };
  const isLoading = () => {
    const cur = current();
    return cur !== null && cur.src === "" && !isUnfetchable() && activeFetchError() === null;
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

  /**
   * The `<Image>` layout box: FIXED. It never reads `naturalSize`, `zoom` or `rotationDeg`, so NSH decodes one bitmap
   * per slide (cache key = src + width x height). Zoom and rotation are GPU `scale`/`rotate` on the layers above it.
   */
  const decodeWidth = () => Math.min(GALLERY_MAX_DECODE_WIDTH, fitWidth());
  const decodeHeight = () => Math.min(GALLERY_MAX_DECODE_HEIGHT, fitHeight());
  const stageReady = () => stageSize().width > 0 || stageFallback();

  /** The painted `contain` rect of the picture inside the fixed decode box (unrotated). */
  const paintedBox = () => computeContainBox(naturalSize(), decodeWidth(), decodeHeight(), 0);
  /** GPU factor that fits the picture back into the stage after a 90°/270° turn (1 at 0°/180°). */
  const rotateFitScale = () =>
    computeRotateFitScale(naturalSize(), decodeWidth(), decodeHeight(), fitWidth(), fitHeight(), rotationDeg());
  const effectiveScale = () => zoom() * rotateFitScale();
  /** The painted box at zoom 100% as the user sees it (rotation + fit applied): what the pan clamp works with. */
  const containBox = () => {
    const painted = paintedBox();
    if (!rotationSwapsAxes(rotationDeg())) return painted;
    const k = rotateFitScale();
    return { width: Math.max(1, Math.round(painted.height * k)), height: Math.max(1, Math.round(painted.width * k)) };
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

  // Reset zoom, pan, rotation & error on open or slide change; ensure the viewed slide's full-size media.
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
      if (item.src !== "" && item.needsFullMedia !== true && typeof item.attachmentId === "number") {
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

  // RS #454: ask for the small filmstrip file of the cells that are about to mount an `<Image>` (the +-window around the
  // active slide). `requestedThumbs` makes it one call per image per open dialog; the screen's thumbnail LRU does the rest.
  const requestedThumbs = new Set<number>();
  effect(() => {
    if (!props.open()) {
      requestedThumbs.clear();
      return;
    }
    const list = props.images();
    if (list.length === 0) return;
    const center = Math.max(0, Math.min(list.length - 1, Math.floor(props.activeIndex())));
    const lo = Math.max(0, center - GALLERY_THUMB_WINDOW);
    const hi = Math.min(list.length - 1, center + GALLERY_THUMB_WINDOW);
    for (let i = lo; i <= hi; i += 1) {
      const it = list[i];
      if (it === undefined || typeof it.attachmentId !== "number") continue;
      if (it.thumbPending !== true) {
        // Resolved (or failed -> old path): forget it, so a later LRU eviction can ask again.
        requestedThumbs.delete(it.attachmentId);
        continue;
      }
      if (requestedThumbs.has(it.attachmentId)) continue;
      requestedThumbs.add(it.attachmentId);
      props.onEnsureThumb?.(it.attachmentId, it.localPath ?? null);
    }
  });

  // If the stage never reports a layout (headless), mount the image on the fallback box after a short grace.
  effect(() => {
    if (!props.open() || stageSize().width > 0) {
      stageFallback.set(false);
      return;
    }
    // A real window always reports a layout; give it longer so the 1280x800 fallback box never decodes first.
    const timer = setTimeout(() => stageFallback.set(true), win === null ? 250 : 1500);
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

  /**
   * The fixed `<Image>` box is the letterbox/pillarbox too, so a press on its empty dark margin (at zoom <= 1, once the
   * natural size is known and the press knows its local position) counts as a press on the dark area: it closes.
   */
  const isOutsidePaintedImage = (pos: { x: number; y: number } | undefined): boolean =>
    isPressOutsidePaintedImage(pos, naturalSize(), zoom(), decodeWidth(), decodeHeight(), paintedBox());

  /** A press on the image body toggles 100% <-> 200%; it never closes the lightbox (the image is the innermost pressable). */
  const handleImagePress = (e?: { position?: { x: number; y: number } }) => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    if (isOutsidePaintedImage(e?.position)) {
      handleClose();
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
  const motion = () => (reduceMotion() ? "" : "transition duration-150 ease-out");

  return (
    <Dialog
      testID="image-gallery-modal"
      open={props.open()}
      presentation="fullScreen"
      animation={reduceMotion() ? "none" : "fade"}
      accessibilityLabel={current()?.fileName || "Xem ảnh"}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => {
        if (!e.open) handleClose();
      }}
      class="h-full w-full flex-1 flex-col bg-lightbox-backdrop"
    >
      {/* Closed = nothing mounted: no stage, no decoded bitmap, no filmstrip thumbnails stay alive (RS #414). */}
      <If when={props.open()}>
      <View class="h-full w-full min-h-0 flex-1 flex-col">
        {/* Floating glass top bar: counter + name on the left, zoom / rotate / fullscreen / actions on the right. */}
        <View class="shrink-0 flex-row items-center justify-between gap-3 px-4 pt-3 pb-1">
          <View class="min-w-0 flex-1 flex-row items-center gap-3">
            <View class="shrink-0 rounded-full border border-lightbox-edge bg-lightbox-glass px-3 py-1.5" style={GLASS_HUD_STYLE}>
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
            style={GLASS_HUD_STYLE}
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
              tooltip={<Tooltip text="Vừa khung (0)" placement="bottom" delay={180} />}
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
              icon="external-link"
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
            const w = bounds.size.width;
            const h = bounds.size.height;
            if (!(w > 0 && h > 0)) return;
            const prev = stageSize();
            if (prev.width <= 0) {
              // RS #451: the very first layout (and the second one GTK4 sends right after) settles before the image
              // is boxed, so the first open decodes once. `stageSize` is kept across open/close afterwards.
              pendingStage = { width: w, height: h };
              if (settleTimer !== null) clearTimeout(settleTimer);
              settleTimer = setTimeout(() => {
                settleTimer = null;
                if (pendingStage !== null) stageSize.set(pendingStage);
              }, GALLERY_STAGE_SETTLE_MS);
              return;
            }
            // Sub-2pt jitter must not re-box (and so re-decode) the image.
            if (Math.abs(w - prev.width) >= 2 || Math.abs(h - prev.height) >= 2) {
              stageSize.set({ width: w, height: h });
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
                testID="gallery-zoom-layer"
                accessibilityValue={{ text: String(zoom()) }}
                style={{ scale: effectiveScale() }}
                class={`items-center justify-center ${motion()}`}
              >
                <View
                  testID="gallery-rotate-layer"
                  accessibilityValue={{ text: String(rotationDeg()) }}
                  style={{ rotate: `${rotationDeg()}deg` }}
                  class={`items-center justify-center ${motion()}`}
                >
                  <Each
                    of={current() && current()!.src !== "" && stageReady() ? [current()!] : []}
                    key={(img) => img.key}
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
                        }}
                        onPressDown={(e) => beginDrag(e.pagePosition.x, e.pagePosition.y)}
                        onPressUp={endDrag}
                        onPress={handleImagePress}
                        style={{
                          width: decodeWidth(),
                          height: decodeHeight(),
                          objectFit: "contain",
                        }}
                        fadeDuration={0}
                        class={`rounded-[6px] ${
                          zoom() > 1 ? (isDragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-pointer"
                        }`}
                        onError={() => imageError.set(true)}
                      />
                    )}
                  </Each>
                </View>
              </View>
            </View>
          </If>

          <If when={current() === null || isUnfetchable() || activeFetchError() !== null || (isLoaded() && imageError())}>
            <View testID="gallery-image-error" class="max-w-[420px] items-center gap-2 px-5 py-8">
              <Icon name="image" size={28} class="tint-lightbox-ink-muted" />
              <Text class="select-none text-center text-[13px] leading-[1.45] text-lightbox-ink-muted">
                {activeFetchError() ?? "Không thể hiển thị ảnh này."}
              </Text>
            </View>
          </If>

          {/* Round floating prev / next at the stage edges. */}
          <View class="absolute left-4 top-1/2 -mt-[22px]">
            <Base
              testID="gallery-prev-btn"
              accessibilityLabel="Ảnh trước"
              tooltip={<Tooltip text="Ảnh trước (←)" placement="right" delay={180} />}
              disabled={total() <= 1}
              onPress={goPrev}
              class={`h-11 w-11 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] motion-reduce:active:scale-100 disabled:active:scale-100 disabled:opacity-30 ${FOCUS}`}
            >
              <Icon name="chevron-left" size={22} class="tint-lightbox-ink" />
            </Base>
          </View>
          <View class="absolute right-4 top-1/2 -mt-[22px]">
            <Base
              testID="gallery-next-btn"
              accessibilityLabel="Ảnh tiếp"
              tooltip={<Tooltip text="Ảnh tiếp (→)" placement="left" delay={180} />}
              disabled={total() <= 1}
              onPress={goNext}
              class={`h-11 w-11 items-center justify-center rounded-full border border-lightbox-edge bg-lightbox-glass cursor-pointer disabled:cursor-default transition duration-150 ease-out hover:bg-lightbox-glass-hover active:scale-[0.94] motion-reduce:active:scale-100 disabled:active:scale-100 disabled:opacity-30 ${FOCUS}`}
            >
              <Icon name="chevron-right" size={22} class="tint-lightbox-ink" />
            </Base>
          </View>
        </View>

        {/* Floating glass filmstrip: centered pill, 52px thumbs, the active one outlined, auto-centered. */}
        <If when={total() > 1}>
          <View class="shrink-0 items-center px-4 pt-1 pb-4">
            <View testID="gallery-filmstrip" class="max-w-full rounded-2xl border border-lightbox-edge bg-lightbox-glass p-1.5" style={GLASS_HUD_STYLE}>
              <Scroll
                ref={(r) => {
                  thumbScrollRef = r;
                  // The strip mounts with the open dialog: re-centre the active thumb once it exists (outside tracking).
                  queueMicrotask(() => r.scrollTo({ x: thumbScrollX(), animated: false }));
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
                  <Each of={props.images()} key={(img) => `${img.key}:${thumbSrcOf(img)}`}>
                    {(img, idx) => (
                      <Base
                        testID={`gallery-thumb-${idx()}`}
                        accessibilityLabel={img().fileName || `Ảnh ${idx() + 1}`}
                        onPress={() => props.onChangeIndex(idx())}
                        class={`h-[52px] w-[52px] shrink-0 overflow-hidden rounded-[10px] border-2 cursor-pointer disabled:cursor-default transition duration-150 ease-out ${FOCUS} ${safeIndex() === idx() ? "border-lightbox-ink opacity-100" : "border-transparent opacity-60 hover:opacity-100"}`}
                      >
                        {/* Only slides within +-GALLERY_THUMB_WINDOW of the active one mount a decoded `<Image>`. */}
                        <If when={Math.abs(idx() - safeIndex()) <= GALLERY_THUMB_WINDOW && thumbSrcOf(img()) !== ""}>
                          <Image
                            testID={`gallery-thumb-img-${idx()}`}
                            src={thumbSrcOf(img())}
                            style={{ width: 48, height: 48, objectFit: "cover" }}
                            class="rounded-[7px]"
                          />
                        </If>
                        <If when={Math.abs(idx() - safeIndex()) > GALLERY_THUMB_WINDOW || thumbSrcOf(img()) === ""}>
                          <View
                            testID={`gallery-thumb-ph-${idx()}`}
                            class="h-12 w-12 items-center justify-center rounded-[7px] bg-lightbox-glass-hover"
                          >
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
      </If>
    </Dialog>
  );
}
