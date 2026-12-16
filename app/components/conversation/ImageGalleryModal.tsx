import { effect, Image, keymap, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { Button as Base } from "nsh/base";
import { FOCUS, Icon, IconButton, Modal, PRESS, Tooltip } from "../../ui";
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
export const ZOOM_MAX = 4;
export const ZOOM_STEP = 0.25;
export const BASE_WIDTH = 960;
export const BASE_HEIGHT = 680;
export const GALLERY_DRAG_THRESHOLD_PX = 4;
export const GALLERY_THUMB_WIDTH = 52;
export const GALLERY_THUMB_GAP = 8;

export function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value * 100) / 100));
}

/**
 * Clamps a 2D pan offset `(x, y)` to the visible overflow bounds of the zoomed image within the stage.
 * Always returns `{ x: 0, y: 0 }` when `zoom <= 1`.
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
  const vpW = stageWidth > 0 ? Math.min(stageWidth, safeBaseW) : safeBaseW;
  const vpH = stageHeight > 0 ? Math.min(stageHeight, safeBaseH) : safeBaseH;
  const maxPanX = Math.max(0, Math.round((safeBaseW * zoom - vpW) / 2));
  const maxPanY = Math.max(0, Math.round((safeBaseH * zoom - vpH) / 2));
  const cx = Number.isFinite(x) ? Math.round(Math.max(-maxPanX, Math.min(maxPanX, x))) : 0;
  const cy = Number.isFinite(y) ? Math.round(Math.max(-maxPanY, Math.min(maxPanY, y))) : 0;
  return { x: cx, y: cy };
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

/**
 * Spacious OpenMausBot / RustSale v2 lightbox modal for browsing images across the open conversation.
 * Supports prev/next navigation, magnifying glass zoom controls (50%..400%), mouse wheel zoom,
 * 2D click-and-drag grab panning when zoomed in (> 100%) with click-vs-drag guard (>= 4px),
 * auto-scrolling horizontal thumbnail strip, keyboard shortcuts (ArrowLeft, ArrowRight, +/=, -, 0),
 * on-demand media loading & neighbor preloading, save-as, open-file and Esc/x close.
 */
export function ImageGalleryModal(props: ImageGalleryModalProps) {
  const imageError = signal(false);
  const busyAction = signal<"save" | "open" | null>(null);
  const zoom = signal(1);
  const panOffset = signal<{ x: number; y: number }>({ x: 0, y: 0 });
  const isDragging = signal(false);
  const stageSize = signal<{ width: number; height: number }>({ width: 0, height: 0 });
  const thumbViewportW = signal(0);
  const thumbScrollX = signal(0);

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

  const fitWidth = () => {
    const w = stageSize().width;
    return w > 0 ? Math.min(BASE_WIDTH, Math.floor(w)) : BASE_WIDTH;
  };
  const fitHeight = () => {
    const h = stageSize().height;
    return h > 0 ? Math.min(BASE_HEIGHT, Math.floor(h)) : BASE_HEIGHT;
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
      panOffset.set(
        clampPanOffset(curPan.x, curPan.y, clamped, stageSize().width, stageSize().height, fitWidth(), fitHeight()),
      );
    }
  };

  let lastSlideKey: string | null = null;
  let wasOpen = false;
  const requestedAttachments = new Set<number>();

  // Reset zoom, pan & error on modal open or slide key change; ensure current + neighbor media.
  effect(() => {
    const open = props.open();
    if (!open) {
      wasOpen = false;
      lastSlideKey = null;
      requestedAttachments.clear();
      suppressNextClick = false;
      resetPan();
      return;
    }
    const list = props.images();
    const idx = safeIndex();
    const cur = list[idx] ?? null;
    const slideKey = cur?.key ?? null;

    if (!wasOpen || slideKey !== lastSlideKey) {
      zoom.set(1);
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
      panOffset.set(
        clampPanOffset(
          startPanX + dx,
          startPanY + dy,
          zoom(),
          stageSize().width,
          stageSize().height,
          fitWidth(),
          fitHeight(),
        ),
      );
    }
  };

  const endDrag = () => {
    pointerActive = false;
    if (isDragging()) isDragging.set(false);
  };

  const handleImagePress = () => {
    if (suppressNextClick) {
      suppressNextClick = false;
      return;
    }
    toggleZoom();
  };

  const handleWheel = (e: { delta: { x: number; y: number } }) => {
    if (!isLoaded()) return;
    if (!e.delta || e.delta.y === 0) return;
    const step = e.delta.y < 0 ? ZOOM_STEP : -ZOOM_STEP;
    applyZoom(zoom() + step);
  };

  // Keyboard shortcuts while lightbox is open: ArrowLeft, ArrowRight, +/=, -, 0.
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

  return (
    <Modal
      testID="image-gallery-modal"
      open={props.open()}
      title={current()?.fileName || "Xem ảnh"}
      onClose={props.onClose}
      class="m-auto w-[1220px] max-w-[95%] h-[88%] max-h-[92%] flex-col rounded-(--radius-dialog) border border-edge bg-menu p-4 shadow-lg"
    >
      <View class="min-h-0 flex-1 flex-col gap-3">
        {/* Toolbar: counter + timestamp + magnifying-glass zoom controls + save/open actions */}
        <View class="shrink-0 flex-row items-center justify-between gap-3">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <Text testID="gallery-counter" class="select-none text-xs font-semibold text-ink tabular-nums">
              {total() > 0 ? `${safeIndex() + 1} / ${total()}` : "0 / 0"}
            </Text>
            <If when={(current()?.timestamp ?? "") !== ""}>
              <Text class="select-none text-xs text-ink-secondary tabular-nums">
                {hhmm(current()?.timestamp ?? "")}
              </Text>
            </If>
            <If when={(current()?.caption ?? "") !== ""}>
              <Text class="min-w-0 flex-1 truncate text-xs text-ink-secondary">
                {current()?.caption ?? ""}
              </Text>
            </If>
          </View>

          <View class="shrink-0 flex-row items-center gap-1">
            {/* Zoom controls: Lucide zoom-out / maximize-2 reset / zoom-in (50%..400%) */}
            <View class="mr-1 flex-row items-center gap-0.5 rounded-[8px] border border-edge bg-inset px-1 py-0.5">
              <IconButton
                testID="gallery-zoom-out"
                icon="zoom-out"
                iconSize={14}
                label="Thu nhỏ"
                tooltip="Thu nhỏ (-)"
                class="h-6 w-6 rounded-[6px]"
                disabled={!isLoaded() || zoom() <= ZOOM_MIN}
                onPress={zoomOut}
              />
              <Base
                testID="gallery-zoom-reset"
                accessibilityLabel="Đặt lại thu phóng vừa khung"
                tooltip={<Tooltip text="Vừa khung (0)" placement="top" delay={250} />}
                disabled={!isLoaded()}
                onPress={zoomReset}
                class={`h-6 min-w-[72px] flex-row items-center justify-center gap-1 rounded-[6px] px-1.5 cursor-pointer disabled:cursor-default transition-colors duration-150 ${PRESS} ${FOCUS} disabled:opacity-40`}
              >
                <Icon name="maximize-2" size={12} class="tint-ink-secondary" />
                <Text testID="gallery-zoom-level" class="select-none text-xs font-medium text-ink tabular-nums">
                  {zoom() === 1 ? "100% · Vừa khung" : zoomPercentLabel()}
                </Text>
              </Base>
              <IconButton
                testID="gallery-zoom-in"
                icon="zoom-in"
                iconSize={14}
                label="Phóng to"
                tooltip="Phóng to (+)"
                class="h-6 w-6 rounded-[6px]"
                disabled={!isLoaded() || zoom() >= ZOOM_MAX}
                onPress={zoomIn}
              />
            </View>

            <IconButton
              testID="gallery-open-btn"
              icon="folder-open"
              label="Mở tệp"
              tooltip="Mở tệp"
              disabled={!current() || busyAction() !== null}
              onPress={() => { void runOpen(); }}
            />
            <IconButton
              testID="gallery-save-btn"
              icon="download"
              label="Lưu về máy"
              tooltip="Lưu về máy"
              disabled={!current() || busyAction() !== null}
              onPress={() => { void runSave(); }}
            />
          </View>
        </View>

        {/* Stage with left/right navigation, mouse-wheel zoom and 2D click-and-drag grab panning */}
        <View class="min-h-0 flex-1 flex-row items-center justify-between gap-2 rounded-[12px] border border-edge bg-inset px-2 py-3">
          <IconButton
            testID="gallery-prev-btn"
            icon="chevron-left"
            label="Ảnh trước"
            tooltip="Ảnh trước (←)"
            size="md"
            disabled={total() <= 1}
            onPress={goPrev}
          />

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
            class={`relative h-full min-w-0 flex-1 items-center justify-center overflow-hidden rounded-[8px] ${
              zoom() > 1 ? (isDragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-pointer"
            }`}
          >
            <If when={isLoading()}>
              <View testID="gallery-image-loading" class="items-center gap-2 py-8">
                <Icon name="image" size={28} class="tint-ink-tertiary" />
                <Text class="select-none text-[13px] text-ink-secondary">Đang tải ảnh…</Text>
              </View>
            </If>

            <If when={isLoaded() && !imageError()}>
              <View
                testID="gallery-pan-transform"
                style={{ translate: [panOffset().x, panOffset().y] }}
                class="items-center justify-center"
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
                      onPressDown={(e) => beginDrag(e.pagePosition.x, e.pagePosition.y)}
                      onPressUp={endDrag}
                      onPress={handleImagePress}
                      style={{
                        width: Math.round(fitWidth() * zoom()),
                        height: Math.round(fitHeight() * zoom()),
                        objectFit: "contain",
                      }}
                      class={`rounded-[8px] ${
                        zoom() > 1 ? (isDragging() ? "cursor-grabbing" : "cursor-grab") : "cursor-pointer"
                      }`}
                      onError={() => imageError.set(true)}
                    />
                  )}
                </Each>
              </View>
            </If>

            <If when={current() === null || (isLoaded() && imageError())}>
              <View testID="gallery-image-error" class="items-center gap-2 py-8">
                <Icon name="image" size={28} class="tint-ink-tertiary" />
                <Text class="select-none text-[13px] text-ink-secondary">Không thể hiển thị ảnh này.</Text>
              </View>
            </If>
          </View>

          <IconButton
            testID="gallery-next-btn"
            icon="chevron-right"
            label="Ảnh tiếp"
            tooltip="Ảnh tiếp (→)"
            size="md"
            disabled={total() <= 1}
            onPress={goNext}
          />
        </View>

        {/* Auto-scrolling horizontal thumbnail strip when multiple images exist */}
        <If when={total() > 1}>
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
            class="max-h-[68px] shrink-0"
          >
            <View class="flex-row items-center gap-2 py-1">
              <Each of={props.images()} key={(img) => `${img.key}:${img.src}`}>
                {(img, idx) => (
                  <Base
                    testID={`gallery-thumb-${idx()}`}
                    accessibilityLabel={img().fileName || `Ảnh ${idx() + 1}`}
                    onPress={() => props.onChangeIndex(idx())}
                    class={`shrink-0 overflow-hidden rounded-[8px] border-2 cursor-pointer disabled:cursor-default transition-opacity duration-150 ${FOCUS} ${safeIndex() === idx() ? "border-accent opacity-100" : "border-transparent opacity-70 hover:opacity-100"}`}
                  >
                    <If when={img().src !== ""}>
                      <Image
                        src={img().src}
                        style={{ width: 48, height: 48, objectFit: "cover" }}
                        class="rounded-[6px]"
                      />
                    </If>
                    <If when={img().src === ""}>
                      <View class="h-12 w-12 items-center justify-center rounded-[6px] bg-card">
                        <Icon name="image" size={16} class="tint-ink-tertiary" />
                      </View>
                    </If>
                  </Base>
                )}
              </Each>
            </View>
          </Scroll>
        </If>
      </View>
    </Modal>
  );
}
