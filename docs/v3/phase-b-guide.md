# Phase B: đưa các màn còn lại sang thiết kế mới (RS #87)

Dành cho người nhận các màn và hộp thoại còn lại (Lữ Bố). Phase A đã xong nền: `app/theme.json`, `app/ui/*`, `app/Shell.tsx`,
và 6 màn mẫu: Conversation, Leads, Pipeline, Campaign Center, Settings, LicenseModal. Quy tắc đầy đủ: `docs/v3/DESIGN.md`.

## Màn còn lại (đã đổi tên token tự động, chưa dựng lại bố cục)

Dashboard, Templates, Scraper, Categories, Contacts, Outreach, EmailOutreach, WhatsAppOutreach, AiApproval, FacebookHub,
cùng các hộp thoại và panel trong `app/components/` (UpdateModal, LeadDetail, NewChatDialog, ThreadPanels, QuickTemplatesPanel, LeadLinkDialogs…).
Màn nào đã dùng token mới (không còn lỗi màu) nhưng bố cục vẫn kiểu cũ: dựng lại theo mẫu dưới.

## Chia việc Phase B (04/12)

| Nhóm | Người làm | Nhánh | Màn / hộp thoại |
|---|---|---|---|
| B1 màn lớn | Ishar | `feat/nsh-v3-design-b` | FacebookHub, WhatsAppOutreach, Outreach + OutreachLeads, Scraper + ScraperAreaPicker, Dashboard |
| B2 màn vừa | Ishar | `feat/nsh-v3-design-b2` | Templates, Categories, Contacts, EmailOutreach, AiApproval |
| B3 hộp thoại và panel | Ishar | `feat/nsh-v3-design-b3` | NewChatDialog, UpdateModal, LeadImportDialog, LeadDetail, ThreadPanels, QuickTemplatesPanel, LeadLinkDialogs |

Ishar làm cả B1, B2 và B3 (Lữ Bố bận VTQA #260, sau đó sang RS #85). Các nhánh xếp chồng: `feat/nsh-v3-design` (Phase A) → `-b` → `-b2` → `-b3`. Mỗi nhóm một PR, base là nhánh trước nó cho đến khi Phase A vào master. Alice QA sau đó.

## Mẫu một màn

Copy cấu trúc từ `app/screens/CampaignCenterScreen.tsx` (danh sách + hộp thoại) hoặc `app/screens/LeadsScreen.tsx` (bảng + bảng chi tiết).

```tsx
import { Scroll, View, signal } from "nsh";
import { Button, CARD, EmptyState, ErrorState, LoadingState, Page as PageFrame } from "../ui";

export function ExampleScreen() {
  const rows = signal<Row[]>([]);
  const loaded = signal(false);
  const failed = signal(false);

  const load = async () => {
    try { rows.set(await store.list()); failed.set(false); }
    catch (e) { failed.set(true); report(e, { retry: () => { void load(); } }); }
    finally { loaded.set(true); }
  };
  void load();

  return (
    <PageFrame
      title="Tên màn"
      subtitle={loaded() ? `${rows().length} mục` : "Đang mở dữ liệu…"}
      actions={<Button testID="x-new" label="Tạo mới" icon="plus" variant="primary" size="sm" onPress={openNew} />}
    >
      <If when={!loaded()}><LoadingState rows={4} /></If>
      <If when={loaded() && failed() && rows().length === 0}><ErrorState message="Chưa tải được. Thử lại." onRetry={() => { void load(); }} /></If>
      <If when={loaded() && !failed() && rows().length === 0}><EmptyState icon="inbox" title="Chưa có gì" hint="Bấm “Tạo mới” để bắt đầu." /></If>
      <If when={rows().length > 0}>
        <Scroll class="min-h-0 flex-1">
          <View class="gap-3 px-6 pb-6">
            <Each of={rows()} key={(r) => String(r.id)}>{(r) => <View class={`gap-2 p-4 ${CARD}`}>…</View>}</Each>
          </View>
        </Scroll>
      </If>
    </PageFrame>
  );
}
```

## Danh sách kiểm tra (mỗi màn)

1. Bọc bằng `Page` (tiêu đề 20px, phụ đề một dòng, hành động bên phải). Đúng **một** `Button variant="primary"`.
2. Bộ lọc và lựa chọn nhanh dùng `Chip`; chuyển mục dùng `Tabs`; nút chỉ có icon dùng `IconButton` có `label`.
3. Ba trạng thái: tải, rỗng, lỗi. Lỗi phải có signal `failed`, không để kẹt ở "đang tải".
4. Không thẻ trong thẻ; nhóm con trong thẻ hoặc hộp thoại dùng `bg-inset`.
5. Không mã màu thô; không token cũ. Chạy lệnh trong `DESIGN.md` mục 5.
6. Hộp thoại: `Modal`; hộp rộng truyền `class="m-auto max-h-full w-[Npx] max-w-full rounded-(--radius-dialog) border border-edge bg-menu p-5 shadow-lg"`; nội dung dài bọc `Scroll class="min-h-0 flex-1"`. Xác nhận xoá: `Huỷ` có `autoFocus`, nút xoá `destructive`.
7. Chữ dài: `truncate` ở `Text`, `min-w-0` ở khung cha dạng hàng. Vùng cuộn: `min-h-0 flex-1`.
8. Giữ nguyên `testID` mà `app/*.test.tsx` đang dùng (đổi thì sửa test cùng PR).
9. Bàn phím: Tab đi qua mọi điều khiển, vòng focus thấy rõ, Enter gửi form, Esc đóng hộp thoại.
10. Chạy `nsh check` và `nsh test` (từ `app/`, `RUSTSALE_DEMO=1`), qua `heavy-job`.
11. Chụp ảnh sáng và tối, 1280x800 và 960x600: `app/shots/run.sh <thư mục>` (qua `heavy-job`, bọc `timeout 2400`; xây host GPUI, chạy trên Xvfb riêng nên cần `Xvfb` trong PATH hoặc `XVFB=/đường/dẫn`, không dùng `DISPLAY` thật). Cỡ cửa sổ GPUI chỉ đặt được bằng `open(entry, { width, height })` trong `app/shots/Shots.test.tsx` (`setViewport` và đổi cỡ cửa sổ X11 không có tác dụng). Thêm màn mới vào `NAV_IDS` trong `Shots.test.tsx`, hộp thoại mới vào `DIALOGS`. Chỉ dùng dữ liệu demo (`ShotsApp.tsx` tự `Demo.prepare` + `Host.start` + `Demo.seed` trên thư mục tạm của `TMPDIR`). Đính ảnh vào PR.

## Quy trình PR

Một nhánh một nhóm màn, PR vào master, mô tả có ảnh trước/sau. Người duyệt: Ishar. Sau đó Alice QA.
