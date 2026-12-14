import { effect, Image, keymap, Scroll, signal, Text, View } from "nsh";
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

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.25;
const BASE_WIDTH = 600;
const BASE_HEIGHT = 400;

function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value * 100) / 100));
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
 * Lightbox modal for browsing images across the open conversation.
 * Supports prev/next navigation, zoom (50%..400% + click toggle 100% <-> 200%),
 * keyboard shortcuts (ArrowLeft, ArrowRight, +/=, -, 0), on-demand media loading & neighbor preloading,
 * save-as, open-file and Esc/x close.
 */
export function ImageGalleryModal(props: ImageGalleryModalProps) {
  const imageError = signal(false);
  const busyAction = signal<"save" | "open" | null>(null);
  const zoom = signal(1);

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

  let lastSlideKey: string | null = null;
  let wasOpen = false;
  const requestedAttachments = new Set<number>();

  // Reset zoom & error on modal open or slide key change; ensure current + neighbor media.
  effect(() => {
    const open = props.open();
    if (!open) {
      wasOpen = false;
      lastSlideKey = null;
      requestedAttachments.clear();
      return;
    }
    const list = props.images();
    const idx = safeIndex();
    const cur = list[idx] ?? null;
    const slideKey = cur?.key ?? null;

    if (!wasOpen || slideKey !== lastSlideKey) {
      zoom.set(1);
      imageError.set(false);
      wasOpen = true;
      lastSlideKey = slideKey;
    }

    // Track current src so switching from "" -> data URL clears any stale error flag.
    if (cur && cur.src !== "") {
      imageError.set(false);
    }

    for (const attId of galleryPreloadTargets(list, idx)) {
      if (!requestedAttachments.has(attId)) {
        requestedAttachments.add(attId);
        props.onEnsureMedia?.(attId);
      }
    }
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
    zoom.set(clampZoom(zoom() + ZOOM_STEP));
  };

  const zoomOut = () => {
    if (!isLoaded()) return;
    zoom.set(clampZoom(zoom() - ZOOM_STEP));
  };

  const zoomReset = () => {
    zoom.set(1);
  };

  const toggleZoom = () => {
    if (!isLoaded()) return;
    zoom.set(zoom() > 1 ? 1 : 2);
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
      class="m-auto w-[780px] max-w-[92%] max-h-[90%] rounded-(--radius-dialog) border border-edge bg-menu p-4 shadow-lg"
    >
      <View class="gap-3">
        {/* Toolbar: counter + timestamp + zoom controls + save/open actions */}
        <View class="flex-row items-center justify-between gap-3">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <Text testID="gallery-counter" class="text-xs font-semibold text-ink tabular-nums">
              {total() > 0 ? `${safeIndex() + 1} / ${total()}` : "0 / 0"}
            </Text>
            <If when={(current()?.timestamp ?? "") !== ""}>
              <Text class="text-xs text-ink-secondary tabular-nums">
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
            {/* Zoom controls: 50%..400% */}
            <View class="mr-1 flex-row items-center gap-0.5 rounded-[8px] border border-edge bg-inset px-1 py-0.5">
              <Base
                testID="gallery-zoom-out"
                accessibilityLabel="Thu nhỏ"
                tooltip={<Tooltip text="Thu nhỏ (-)" placement="top" delay={250} />}
                disabled={!isLoaded() || zoom() <= ZOOM_MIN}
                onPress={zoomOut}
                class={`h-6 w-6 items-center justify-center rounded-[6px] cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS} disabled:opacity-40`}
              >
                <Text class="text-[14px] font-semibold leading-none text-ink-secondary">−</Text>
              </Base>
              <Base
                testID="gallery-zoom-reset"
                accessibilityLabel="Đặt lại thu phóng vừa khung"
                tooltip={<Tooltip text="Vừa khung (0)" placement="top" delay={250} />}
                disabled={!isLoaded()}
                onPress={zoomReset}
                class={`h-6 min-w-[60px] flex-row items-center justify-center gap-1 rounded-[6px] px-1.5 cursor-pointer disabled:cursor-default ${PRESS} ${FOCUS} disabled:opacity-40`}
              >
                <Text testID="gallery-zoom-level" class="text-xs font-medium text-ink tabular-nums">
                  {zoom() === 1 ? "100% · Vừa khung" : zoomPercentLabel()}
                </Text>
              </Base>
              <IconButton
                testID="gallery-zoom-in"
                icon="plus"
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

        {/* Stage with left/right navigation and zoomable Scroll */}
        <View class="h-[440px] flex-row items-center justify-between gap-2 rounded-[12px] border border-edge bg-inset px-2 py-3">
          <IconButton
            testID="gallery-prev-btn"
            icon="chevron-left"
            label="Ảnh trước"
            tooltip="Ảnh trước (←)"
            size="md"
            disabled={total() <= 1}
            onPress={goPrev}
          />

          <View class="h-full min-w-0 flex-1 items-center justify-center">
            <If when={isLoading()}>
              <View testID="gallery-image-loading" class="items-center gap-2 py-8">
                <Icon name="image" size={28} class="tint-ink-tertiary" />
                <Text class="text-[13px] text-ink-secondary">Đang tải ảnh…</Text>
              </View>
            </If>

            <If when={isLoaded() && !imageError()}>
              <Scroll
                testID="gallery-zoom-scroll"
                minimumZoomScale={ZOOM_MIN}
                maximumZoomScale={ZOOM_MAX}
                zoomScale={zoom()}
                centerContent
                class="h-full w-full"
                contentClass="grow items-center justify-center"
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
                      onPress={toggleZoom}
                      style={{
                        width: Math.round(BASE_WIDTH * zoom()),
                        height: Math.round(BASE_HEIGHT * zoom()),
                        objectFit: "contain",
                      }}
                      class="rounded-[8px] cursor-pointer"
                      onError={() => imageError.set(true)}
                    />
                  )}
                </Each>
              </Scroll>
            </If>

            <If when={current() === null || (isLoaded() && imageError())}>
              <View testID="gallery-image-error" class="items-center gap-2 py-8">
                <Icon name="image" size={28} class="tint-ink-tertiary" />
                <Text class="text-[13px] text-ink-secondary">Không thể hiển thị ảnh này.</Text>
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

        {/* Thumbnail strip when multiple images exist */}
        <If when={total() > 1}>
          <Scroll horizontal class="max-h-[64px]">
            <View class="flex-row items-center gap-2 py-1">
              <Each of={props.images()} key={(img) => `${img.key}:${img.src}`}>
                {(img, idx) => (
                  <Base
                    testID={`gallery-thumb-${idx()}`}
                    accessibilityLabel={img().fileName || `Ảnh ${idx() + 1}`}
                    onPress={() => props.onChangeIndex(idx())}
                    class={`overflow-hidden rounded-[8px] border-2 cursor-pointer disabled:cursor-default ${FOCUS} ${safeIndex() === idx() ? "border-accent" : "border-transparent opacity-70 hover:opacity-100"}`}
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
