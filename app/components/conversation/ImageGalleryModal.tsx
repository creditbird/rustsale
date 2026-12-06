import { effect, Image, Scroll, signal, Text, View } from "nsh";
import { Button as Base } from "nsh/base";
import { FOCUS, Icon, IconButton, Modal } from "../../ui";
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
}

/**
 * Lightbox modal for browsing images across the open conversation.
 * Supports prev/next navigation, position counter (e.g. "2 / 5"), save-as, open-file and Esc/x close.
 */
export function ImageGalleryModal(props: ImageGalleryModalProps) {
  const imageError = signal(false);
  const busyAction = signal<"save" | "open" | null>(null);

  const safeIndex = () => stepMatchIndex(props.activeIndex(), 0, props.images().length);
  const current = (): GalleryImageItem | null => props.images()[safeIndex()] ?? null;
  const total = () => props.images().length;

  effect(() => {
    const cur = current();
    void cur?.src;
    imageError.set(false);
  });

  const goPrev = () => {
    if (total() <= 1) return;
    props.onChangeIndex(stepMatchIndex(safeIndex(), -1, total()));
  };

  const goNext = () => {
    if (total() <= 1) return;
    props.onChangeIndex(stepMatchIndex(safeIndex(), 1, total()));
  };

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

  return (
    <Modal
      testID="image-gallery-modal"
      open={props.open()}
      title={current()?.fileName || "Xem ảnh"}
      onClose={props.onClose}
      class="m-auto w-[780px] max-w-[92%] max-h-[90%] rounded-(--radius-dialog) border border-edge bg-menu p-4 shadow-lg"
    >
      <View class="gap-3">
        {/* Toolbar: counter + timestamp + save/open actions */}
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

        {/* Stage with left/right navigation */}
        <View class="h-[440px] flex-row items-center justify-between gap-2 rounded-[12px] border border-edge bg-inset px-2 py-3">
          <IconButton
            testID="gallery-prev-btn"
            icon="chevron-left"
            label="Ảnh trước"
            tooltip="Ảnh trước"
            size="md"
            disabled={total() <= 1}
            onPress={goPrev}
          />

          <View class="min-w-0 flex-1 items-center justify-center">
            <If when={current() !== null && !imageError()}>
              <Image
                testID="gallery-active-image"
                src={current()?.src ?? ""}
                style={{ width: 600, height: 400, objectFit: "contain" }}
                class="rounded-[8px]"
                onError={() => imageError.set(true)}
              />
            </If>
            <If when={current() === null || imageError()}>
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
            tooltip="Ảnh tiếp"
            size="md"
            disabled={total() <= 1}
            onPress={goNext}
          />
        </View>

        {/* Thumbnail strip when multiple images exist */}
        <If when={total() > 1}>
          <Scroll horizontal class="max-h-[64px]">
            <View class="flex-row items-center gap-2 py-1">
              <Each of={props.images()} key={(img) => img.key}>
                {(img, idx) => (
                  <Base
                    testID={`gallery-thumb-${idx()}`}
                    accessibilityLabel={img().fileName || `Ảnh ${idx() + 1}`}
                    onPress={() => props.onChangeIndex(idx())}
                    class={`overflow-hidden rounded-[8px] border-2 cursor-pointer disabled:cursor-default ${FOCUS} ${safeIndex() === idx() ? "border-accent" : "border-transparent opacity-70 hover:opacity-100"}`}
                  >
                    <Image
                      src={img().src}
                      style={{ width: 48, height: 48, objectFit: "cover" }}
                      class="rounded-[6px]"
                    />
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
