// Headless test entry for RS #554: verifies ImageGalleryModal immediately renders
// `gallery-image-error` (not an infinite loading spinner) for unfetchable slides
// (`src: ""` with `attachmentId: null` or `attachmentId <= 0`), while still showing
// `gallery-image-loading` and invoking `onEnsureMedia` for fetchable `attachmentId > 0`.
import "../assets/fonts/Inter-Regular.ttf";
import "../assets/fonts/Inter-Medium.ttf";
import "../assets/fonts/Inter-SemiBold.ttf";
import { mount, signal, Text, View } from "nsh";
import { ImageGalleryModal } from "../components/conversation/ImageGalleryModal";
import type { GalleryImageItem } from "../stores/conversationAdv";

const ITEMS: GalleryImageItem[] = [
  {
    key: "unfetchable-null",
    attachmentId: null,
    messageId: 101,
    src: "",
    fileName: "broken-null.jpg",
  },
  {
    key: "unfetchable-synthetic",
    attachmentId: -9002,
    messageId: 102,
    src: "",
    fileName: "wa-synthetic-fallback.jpg",
  },
  {
    key: "fetchable-positive",
    attachmentId: 9003,
    messageId: 103,
    src: "",
    fileName: "pending-worker.jpg",
  },
];

function GalleryUnfetchableTestApp() {
  const open = signal(true);
  const activeIndex = signal(0);
  const ensured = signal<number[]>([]);

  return (
    <View class="flex-1 bg-app">
      <Text testID="ensured-ids">{`ensured:${ensured().join(",")}`}</Text>
      <ImageGalleryModal
        open={open}
        images={() => ITEMS}
        activeIndex={activeIndex}
        onChangeIndex={(idx) => activeIndex.set(idx)}
        onClose={() => open.set(false)}
        onSaveImage={() => {}}
        onOpenImageFile={() => {}}
        onEnsureMedia={(id) => {
          ensured.update((prev) => (prev.includes(id) ? prev : [...prev, id]));
        }}
      />
    </View>
  );
}

mount(GalleryUnfetchableTestApp);
