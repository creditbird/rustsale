# RS v3: perf spike (P0c)

Ngày đo: 2026-11-22. Máy: Linux (CachyOS), X server phần mềm không có compositor, không có GPU thật.
Dữ liệu: bản sao chỉ-đọc `~/.local/share/com.rustsale.crm.v3-dev/rustsale.db` (342 MB; 4.607 khách; hội thoại dài nhất 31.983 tin).
Không mở thư mục dữ liệu thật, không đăng nhập Zalo/WhatsApp.

## 1. Phiên bản NSH: 0.8.1 (đo ở mục này và các mục sau là trên 0.6.1)

- Từ #86 (04/12/2026) v3 chạy trên NSH 0.8.1, trùng tag của skill `nsh`/`nsh-design-guides` trong `.agents/skills`. Các số đo bên dưới do 22 đến 24/11 trên 0.6.1 và chưa đo lại.
- `nsh-core` và `nsh-base` ghim `=0.8.1` trong `native/Cargo.toml`; build mixed (TSX + crate Rust `#[native_module]`) chạy thật.
- CLI đang cài cũ hơn (0.4) không có đủ lệnh mixed; đã dùng CLI cập nhật để chạy `check`, `test`, `run`.
- Framework còn ở 0.x và đổi nhanh: khóa phiên bản trong `native/Cargo.toml` và đọc https://nsh.dev/docs trước khi nâng.

## 2. Số đo v3 (đo thật)

| Mục tiêu | Ngưỡng | v3 đo được | Kết luận |
|---|---|---|---|
| Lọc/sắp xếp bảng khách (4.6k dòng) | < 100 ms | Rust: **0,2 đến 5,6 ms** (release và hiển thị trên caption “lọc X ms”); từ lúc bấm tới khi đổi chữ trên màn hình, headless: **~115 ms** (gồm chu kỳ chờ 100 ms của vòng thăm dò test, nên chặn trên) | Đạt phần xử lý. Chưa chứng minh được end-to-end dưới 100 ms trên màn hình thật |
| Cuộn hội thoại 31.983 tin, 60 fps, không dòng trắng | 60 fps | Commit mỗi khung khi cuộn (headless, **bản debug**): **~0,6 ms**, ổn định ~230 node, 31 đến 36 mount item; 0/8 khung trống. Lần nạp thêm tin cũ: 7,8 ms. Mở hội thoại: 194 ms headless | Phần app đạt với biên lớn. **Fps thật chưa đo được** (xem mục 4) |
| Khởi động nguội tới màn đầu dùng được | < 1 s | **3,1 s** (bản debug, gpui, gồm nạp 4.6k khách); tự nạp bất đồng bộ nên khung sườn hiện ngay, bảng hiện skeleton rồi dữ liệu | **Chưa đạt trên bản debug; bản release chưa đo chính xác** |
| Bộ nhớ khi rảnh | < 150 MB | Bản **release** gpui host, bảng khách đã nạp: **167 MB** (ổn định). Bản debug mở hội thoại: ~250 MB | **Trượt 17 MB** trên host này |
| Lời gọi chặn luồng UI | 0 | Nạp khách, mở và cuộn hội thoại đều là `async` + `blocking`; chỉ `query`/`window` trong bộ nhớ chạy đồng bộ, 0,2 đến 5,6 ms | Đạt (theo thiết kế; chưa có công cụ đếm tự động) |

Số Rust (cargo test --release, `native/src/perf.rs`, chạy ignored):

| Việc | Thời gian |
|---|---|
| Nạp 4.607 khách (một lần, ngoài luồng UI, phụ thuộc cache) | 115 đến 830 ms |
| `query` + `window` (lọc/sắp xếp) | 0,2 đến 2,6 ms |
| Đếm tin của hội thoại | ~4 ms |
| Cửa sổ 200 tin (SQL LIMIT/OFFSET) | 2,8 đến 6,5 ms |
| Tìm hội thoại dài nhất (GROUP BY) | 1 đến 2,7 s (chỉ cần cho spike; ngoài luồng UI; core thật sẽ có chỉ mục/sẵn id) |

Quyết định đã làm nhờ số đo: sắp xếp lần đầu 66 đến 98 ms do cấp phát khi so sánh, nay tính sẵn khóa chữ thường: còn 1 đến 2,5 ms. Mở 32k tin đồng bộ mất ~880 ms và chặn UI, nên chuyển thành cửa sổ bất đồng bộ.

## 3. Số đo v2 (bản release 2535767, identifier `com.rustsale.crm.v2bench`, DB v3-dev đã làm sạch, `env -u` các khóa AI, cổng 8798)

Cổng License/HWID hiện modal "Activation Required". Theo quyết định của Nakroth, không đăng nhập; và **cột cuộn/lọc của v2 bị bỏ**: cửa sổ v2 bị che bởi cửa sổ khác trên màn hình dùng chung, không có devtools trong bản release, và gõ phím/ấn chuột vào đó có nguy cơ chạm cửa sổ của chủ. Chỉ đo thứ không cần thao tác UI:

| Mục v2 | Giá trị |
|---|---|
| Cửa sổ xuất hiện (tiêu đề "RustSale CRM & Outreach Pro") | ~0,26 s sau khi chạy binary (mới là khung vỏ, **chưa phải** bảng có dữ liệu; không có mốc tương đương) |
| RSS rảnh sau ~60 s (có lớp phủ Activation, giao diện Svelte đã nạp) | tiến trình chính 125 MB + WebKitWebProcess 436 MB + WebKitNetworkProcess 66 MB = **~627 MB** (+30 MB swap) |

Thư mục `com.rustsale.crm.v2bench` và worktree `wt-v2-bench` đã xóa.

## 4. Số đo v3 bản release (gpui, `nsh run --target gpui --release --trace`, `env -u` các khóa AI, DB v3-dev, 4.639 khách, hội thoại dài nhất 31.983 tin)

Điều kiện: **máy tải 17 đến 40 trên 8 nhân** do build của các bot khác suốt lúc đo; không drop page cache (cần sudo); font Inter đã đóng gói.

| Mục | Kết quả |
|---|---|
| Cold start: từ lúc host khởi động tới khi bảng khách có dữ liệu, lần chạy đầu | 4.012 ms |
| Cold start, 5 lần chạy ấm kế tiếp (load ~17) | 1.521, 1.219, 1.303, 2.515, 1.374 ms: **median 1.374 ms** (chưa đạt < 1 s) |
| Chia nhỏ một lần chạy (load ~17) | host khởi động tới khi app chạy: 1.350 ms; tải 4.639 khách trong Rust: 173 ms; vẽ dữ liệu: 4 ms. Khung đầu 79 ms (eval 5,9 ms) |
| Thời gian CPU của host tới mốc đó (không phụ thuộc tải), 5 lần | 1.320, 840, 770, 640, 760 ms: **median 770 ms** |
| App TSX trống cùng host (cùng cách đo) | CPU 410 đến 490 ms. Tức phần app của ta ~330 ms CPU, phần host gpui ~440 ms CPU |
| Cuộn bảng khách (150 cú cuộn xdotool, 150 commit) | commit median 0,67 ms, p95 5,7 ms, max 208 ms; 3/150 commit (2%) > 16,7 ms: lần nạp thêm trang 200 dòng (21 ms và 208 ms, 179 ms trong `list js`) và một lần 14 ms. Nghi do GC/nối mảng khi tải trang tiếp, cần xử lý ở P1 |
| Cuộn hội thoại 31.983 tin (120 cú cuộn, 65 commit) | median 0,46 ms, p95 0,69 ms, max 0,82 ms; 0 commit > 16,7 ms |
| RAM đỉnh (VmHWM) | 151 đến 159 MB |
| RAM rảnh 2 phút, màn khách | RSS 7 MB + 49 MB đã bị hệ điều hành đẩy sang swap = **~55 MB** (RSS thô tụt vì máy đang thiếu RAM, swap 20/23 GB, nên dùng RSS+swap) |
| RAM rảnh 2 phút, màn hội thoại | cùng tiến trình sau khi mở hội thoại: RSS 10 MB + swap, tổng ước ~55 đến 80 MB; RSS ngay sau khi vẽ xong: 46 đến 77 MB |

So với v2: RAM rảnh ~55 đến 80 MB (v3) so với ~627 MB (v2), tức nhỏ hơn khoảng 8 lần.

Ảnh chụp lại bằng dữ liệu giả (demo seed) sẽ bổ sung sau; ảnh cũ chụp từ DB thật đã bị gỡ vì chứa tên và tin nhắn Zalo thật.

## 4b. Cột linux (GTK 4), `nsh package --target linux`, đo 22/11 09:00 đến 09:20

Build được sau khi cài `webkitgtk-6.0` 2.54.3 (chủ đồng ý 22/11). Lý do cần gói này: nsh-cli luôn build host Linux của app mixed (Rust + TSX) với feature `webview` của `nsh-platform-linux` (`HOST_ONLY_FEATURES` trong `rust_app.rs`), nên thiếu `javascriptcoregtk-6.0.pc` là lỗi build dù app không dùng WebView. Build release lần đầu 17 phút 44 giây; `.nsh/out/RustSale` 67 MB (tar.gz 22 MB). Cùng DB v3-dev 4.643 khách, `env -u` khóa AI, máy tải ~20 trên 8 nhân.

| Mục | gpui (mục 4) | linux GTK4 | Tỉ lệ |
|---|---|---|---|
| Cold start wall tới khi bảng có dữ liệu, 5 lần ấm (lần đầu bỏ) | median 1.374 ms | 1.935, 2.079, 2.266, 2.544, 2.553: **median 2.266 ms** (lần đầu 1.657) | 1,65x |
| CPU host tới mốc đó, median | 770 ms | 710 đến 780 ms, **median 750 ms** | ~1x |
| Cuộn bảng khách, commit (150 cú cuộn thật) | median 0,67 ms, p95 5,7 ms, max 208 ms | median 1,0 ms, **p95 16,2 ms**, max 136 ms; 4/71 commit > 16,7 ms | p95 2,8x |
| RAM rảnh sau 2 phút, màn khách | ~55 MB (RSS+swap, lúc máy thiếu RAM) | RSS 154 MB + swap 16 MB = **~170 MB**; Pss 140 MB (file-backed 106 MB: thư viện GTK/WebKit dùng chung) | ~3x |
| RAM đỉnh VmHWM | 151 đến 159 MB | 169 MB | ~1,1x |

Ảnh GTK4 chụp lại bằng dữ liệu giả sẽ bổ sung sau (ảnh cũ đã gỡ vì chứa dữ liệu thật).

Đọc số:
- Cold start theo CPU không khác gpui; chênh wall (1,65x) đến từ tải máy, chưa vượt ngưỡng 2x.
- **Rủi ro cần lưu ý (vượt 2x):** p95 commit khi cuộn là 16,2 ms so với 5,7 ms của gpui (2,8x). Số commit chỉ là phần JS/layout; GTK vẽ bằng CPU nên chi phí vẽ cao hơn. Số `--fps` trong lúc cuộn: paint 15 đến 52 ms trung bình, frame p95 ~70 ms, fps 2 đến 8 (máy tải 20, nên chưa đủ để kết luận mượt hay không trên máy yên tĩnh). gpui không có `--fps` nên không so trực tiếp được.
- RAM rảnh GTK4 cao hơn gpui, nhưng 106 MB là thư viện hệ thống dùng chung; Pss_Anon chỉ 34 MB. So với v2 (~627 MB) vẫn nhỏ hơn ~3,7 lần.
- Việc nên làm: đo lại cuộn và fps trên máy yên tĩnh trước khi chốt GTK4 là bản phát hành Linux; nếu vẫn chậm thì Nakroth quyết có viết host GPUI hay không.

**Runtime có cần webkitgtk-6.0 không: CÓ (kiểm 22/11, bản `nsh package --target linux`, 68 MB).**
- `readelf -d .nsh/out/RustSale/RustSale | grep NEEDED` có `libwebkitgtk-6.0.so.4`, `libjavascriptcoregtk-6.0.so.1`, `libgtk-4.so.1`. `ldd` giải được cả ba về `/usr/lib/`. Đây là phụ thuộc liên kết động cứng (DT_NEEDED), không phải nạp lười: thiếu thư viện thì trình nạp từ chối chạy binary, dù app không mở WebView nào.
- Metadata gói không khai phụ thuộc: `nsh/app.json` chỉ có name/id/version/schemes, `.desktop` không có trường nào về gói; `RustSale.tar.gz` chỉ chứa binary + bundle, không kèm thư viện. Người dùng cuối phải tự cài `webkitgtk-6.0` (Arch), `libwebkitgtk-6.0-4` (Debian/Ubuntu 24.04+), `webkitgtk6.0` (Fedora), kèm GTK 4.14+. Đó là vài trăm MB phụ thuộc cho một app không dùng WebView.
- Nguyên nhân: nsh-cli luôn bật feature `webview` của `nsh-platform-linux` khi build host app mixed (`HOST_ONLY_FEATURES`, mục trên).
- Đề xuất (chưa làm, không vá nsh-cli): (1) gói `.deb`/`.rpm`/PKGBUILD tự ta viết cho bản phát hành, khai `Depends: libwebkitgtk-6.0-4, libgtk-4-1`; (2) hỏi upstream nsh (github.com/longbridge/nsh) cho tắt feature `webview` với app không dùng WebView; khi có, binary không còn kéo WebKit. Trong lúc chờ: chọn (1). Nakroth quyết có mở issue upstream không.
- Đã làm (24/11, #49): `packaging/linux/` (`.deb` khai `libwebkitgtk-6.0-4`, `libgtk-4-1 (>= 4.14)`; PKGBUILD khai `webkitgtk-6.0`, `gtk4`; spec `.rpm`). Binary build trên Arch còn cần glibc 2.44 và `libssl.so.4` (OpenSSL 4), nên `.deb` chỉ cài được trên distro mới bằng máy build; bản cho Debian 13 / Ubuntu 24.04 phải build trong chính distro đó (xem `packaging/linux/README.md`).

## 4c. Sửa khựng khi cuộn bảng khách (22/11 10:00 đến 10:13)

**Nguyên nhân:** bảng nạp trang 200 dòng bằng `rows.set([...rows(), ...trang])`; mỗi lần nạp thêm là một commit 14 đến 60 ms (đỉnh 208 ms lúc máy tải), lặp mỗi ~170 commit, đúng ranh giới trang (đo lại trên gpui, 1.500 cú cuộn: 9 commit > 16,7 ms, max 60 ms). Đổi `keyExtractor` sang so sánh theo identity không giúp.

**Sửa (`app/screens/LeadsScreen.tsx`):** `List` chỉ giữ mảng số thứ tự (token `thế hệ * 1.000.000 + chỉ số`, tạo một lần mỗi lần lọc/sắp xếp), không còn nối mảng và không còn `onLoadMore`. Nội dung dòng đọc từ Rust theo trang 64 dòng, khi dòng đó được gắn vào ô lần đầu, rồi lưu cache theo trang. Dữ liệu đã nằm trong bộ nhớ Rust (nạp DB chạy nền bằng `blocking()` từ trước), nên đọc trang là phép đọc bộ nhớ, giao diện không chờ DB. Token đổi mỗi thế hệ để lọc/sắp xếp mới buộc mọi dòng gắn lại.

| Commit khi cuộn 1.500 cú, tải máy 12 đến 20 | Trước (gpui) | Sau (gpui) | Sau (GTK4, cửa sổ 1200x800, tải 5) |
|---|---|---|---|
| median | 519 µs | 440 đến 500 µs | 612 µs |
| p95 | 2,5 ms | 0,95 đến 1,4 ms | 1,27 ms |
| p99 | ~8 ms | 2,6 đến 9,3 ms | 3,8 ms |
| commit > 16,7 ms | 9 | 1 (lặp lại đúng một chỗ, 140 đến 151 ms, `list js` 140 ms) | 7 (max 264 ms) |

Cuộn bảng p95 đạt mục tiêu (< 16,7 ms) trên cả hai host, và p95 GTK4 so với gpui nay ~1 đến 1,3x (trước đó 2,8x, nhưng số cũ chỉ có 71 commit, lúc tải 20; chưa so cùng điều kiện).

**Còn mở:**
- Còn commit lẻ rất chậm: gpui đúng một lần 140 đến 151 ms tại cùng vị trí cuộn trong cả hai lần chạy (`list js` 140 ms, 5 mount items; chưa tìm ra nguyên nhân, nghi GC của QuickJS hoặc một dòng cụ thể); GTK4 có 6 commit 75 đến 167 ms với `list js` ~0,1 ms (tức phần dựng của host, nghi do tải máy) và một commit 264 ms (`list js` 155 ms). p95 không bị ảnh hưởng nhưng người dùng sẽ thấy khựng một nhịp.
- Máy vẫn tải 5 đến 25 trong lúc đo, chưa phải điều kiện "load < 4" mà Nakroth yêu cầu để đo lại cột GTK4 chính thức.
- Ảnh GTK4 đã cuộn: sẽ chụp lại bằng dữ liệu giả (ảnh cũ đã gỡ vì chứa dữ liệu thật).

## 4c. Bản đóng gói `.deb` (24/11, #59)

Gói dựng bằng GitHub Actions ([run 45431490560](https://github.com/creditbird/rustsale/actions/runs/45431490560), nhánh `chore/nsh-v3-linux-package` @87d54b9, nguồn `feat/nsh-v3` @fdbe8fa). Bản dev, không có khóa Supabase. Debian 13: 41.152.680 B, sha256 `acfd0ee9...8273c`; Ubuntu 24.04: 41.113.188 B, sha256 `184112b7...9a8e`. AppImage: `nsh package` không có target này.

Cài thật lên máy chính (CachyOS, X11/XFCE) bằng giải nén `.deb` vào `/` (không có dpkg), chạy `/usr/bin/rustsale`. Mốc: từ lúc chạy đến khi có cửa sổ X của tiến trình (chưa phải lúc bảng khách có dữ liệu; bản đóng gói chỉ in `rs-marker app-eval`).

| Lần | Wall (ms) | CPU (ms) |
|---|---|---|
| 0 (cache lạnh, bỏ ra) | 6.628 | 620 |
| 1 đến 5 | 3.788, 1.363, 565, 1.078, 1.158 | 510, 380, 320, 380, 430 |
| **median 5 lần** | **1.158** | **380** |

Load average 45 đến 52 lúc đo (máy không rảnh), nên wall chưa kết luận được so với mục tiêu 1 s; CPU median 380 ms tới lúc cửa sổ hiện.

Chưa đo trên bản đóng gói: cuộn bảng khách >= 1.500 dòng và cột Pipeline (cần bản dựng `RUSTSALE_DEMO=1`, không được phát hành), tải inbox khi máy rảnh, thời gian tới khi bảng có dữ liệu, dòng `Exec=` của autostart `.desktop` (cần bật công tắc trong app; phiên XFCE đang bật screensaver). Bằng chứng tĩnh: runner dùng backend XDG autostart có `X-GNOME-Autostart-enabled=true` và `current_exe`.

## 5. Giới hạn của phép đo (nói thẳng)

- Chỉ có chi phí commit phía app, không có fps thật (gpui không có `--fps`, GTK cần `webkitgtk-6.0`). xdotool ~130 ms mỗi cú cuộn, chậm hơn người dùng thật.
- Cold start đo qua dev host của `nsh run` (có kết nối websocket tới dev server). `nsh package` **không có target gpui** (chỉ linux GTK, macos AppKit, windows Win32, web), nên chưa có binary đóng gói gpui để đo. Số thật cần đo lại trên máy yên tĩnh và trên binary đóng gói.
- Wall time bị tải 17 đến 40 làm nhiễu rất mạnh (cùng app trống: 1,5 đến 9,6 s tùy lúc), nên đưa thêm thời gian CPU.
- Cuộn bảng khách v2 và cold start v2 đến bảng có dữ liệu: không đo (xem mục 3).
- Mốc `rs-marker` (console.log) trong `App.tsx` và `LeadsScreen.tsx` chỉ để đo, chỉ hiện khi chạy `--trace`.

## 6. Kết luận cho Nakroth

- Đạt: lọc/sắp xếp trong Rust 0,2 đến 5,6 ms; cuộn hội thoại và bảng không khung nào > 16,7 ms ở trạng thái ổn định; RAM rảnh ~55 đến 80 MB (đỉnh 151 đến 159 MB, sát ngưỡng 150).
- Chưa đạt/chưa chứng minh: cold start wall 1,37 s (load 17) so với mục tiêu 1 s, nhưng CPU 0,77 s và host trống đã tốn 0,44 s CPU; việc của app ~0,33 s. Cần máy yên tĩnh để kết luận. Còn vài giật khi nạp trang 200 dòng kế tiếp của bảng khách.
- Kiến trúc (Nakroth 22/11): phát hành bằng target native (`nsh package`: linux GTK4, macos, windows); gpui chỉ để chạy dev và so sánh. Chặn đo GTK4: thiếu webkitgtk-6.0 (mục 4b).

## 7. Chạy lại

```
cd bench
CARGO_TARGET_DIR=/home/arch/Project/test/.target-rustsale-v3 nsh test -j 1 perf.test.tsx          # headless: sort, mở và cuộn hội thoại
CARGO_TARGET_DIR=... nsh test --target gpui screens.test.tsx                                # chụp ảnh (docs/v3/screens)
cd ../native && cargo test --release -- --include-ignored --nocapture                       # số Rust
```

## 4d. P1 screens on both hosts (22/11)

| Màn | gpui (dev, `nsh run --release`) | GTK4 (`nsh package --target linux`) | Test headless |
|---|---|---|---|
| Khách | mở, cuộn, p95 commit ~1 ms | mở, cuộn, p95 1,27 ms (4c) | App.test.tsx 4/4 |
| Hội thoại | mở (App.test) | mở, nạp 31.983 tin (bản sao v3-dev), cuộn được | điều hướng 1/1 |
| Google Maps Scraper | mở, job giả chạy và dừng | mở, job giả chạy tới "Hoàn tất" | Scraper.test.tsx 2/2 |

Ghi chú: Scraper dùng store giả (`app/stores/scraper.ts`) cho tới khi nối core của Toro. Ảnh: `docs/v3/screens/scraper-gpui-form.png`, `scraper-gtk4-release.png`. Ảnh Hội thoại có tin thật từ bản sao nên không đưa vào repo. Máy tải 25 khi chụp, chưa đo cold start lại.

## 4e. GPUI host build: gpui-fast pinned (#55 to 0.1.17, #102 to 0.1.19)

`nsh run --target gpui` stopped building: `nsh-platform-gpui` 0.6.1 asks for `gpui-fast ^0.1.16`, a fresh resolution
picks 0.1.19, and 0.1.19 defines its own `FillOptions` without lyon's `FillOptions::even_odd()` that
`nsh-platform-gpui` calls at `render.rs:466` (E0599). 0.1.17 still re-exports lyon's `FillOptions`.

Fix: `native/Cargo.toml` requires `gpui-fast` and `gpui-fast-platform` as `=0.1.17` under `[target.'cfg(any())'.dependencies]`.
nsh writes the GPUI host's own workspace and lockfile under `app/.nsh/rust/gpui` and resolves it from the app's
requirements (not from `native/Cargo.lock`); `cfg(any())` is false on every target, so the two crates are resolved but
never compiled or linked into the app. Checked: the host builds (9 min cold), connects and draws its first frame.

Update (#102, 05/12): the 0.1.17 pin was removed in #86 (NSH 0.8.1 asks for `gpui-fast ^0.1.19`). A fresh resolution now
picks `gpui-fast-macros 0.1.20`, which uses the unstable `trim_prefix_suffix` library feature and fails on Rust stable
(E0658). The pin is back, this time as the whole `gpui-fast*` group at `=0.1.19` (`gpui-fast`, `-platform`, `-macros`,
`-scheduler`; the four move together, so pinning one alone makes the others fail to resolve), in the same
`[target.'cfg(any())'.dependencies]` table. Checked: a fresh resolution of `app/.nsh/rust/gpui` gives all 10
`gpui-fast*` packages at 0.1.19. To drop the pin: delete that table once a `gpui-fast` release builds on stable, then
delete `app/.nsh/rust/gpui/Cargo.lock` and run `nsh run --target gpui` again.

## 4f. Gói Linux v3 trên desktop thật (RS #59, 05/12/2026)

Cây đo: master `0d3803c` + merge cục bộ `feat/nsh-v3-design-b3` `6826630` (chuỗi #93 đến #96), không conflict. Build `packaging/linux/build.sh` qua `heavy-job` (CGO release, NSH 0.8.1). Chạy từ thư mục `nsh/RustSale` của gói, **không cài vào hệ thống**. Máy chính CachyOS, XFCE trên X11 `DISPLAY=:0` (1920x1080), dữ liệu là 1.800 khách và 450 deal **giả** (`XDG_DATA_HOME` tạm, không dùng DB thật), `env` không có khóa AI.

Hai gói, cùng mã nguồn:

| Gói | Cấu hình Supabase | Dùng để đo |
|---|---|---|
| release | URL + anon key thật, nhúng lúc build (kiểm bằng `assert_supabase_baked`, giá trị không in ra) | khởi động có cổng bản quyền, màn đăng nhập |
| dev (`RUSTSALE_DEV_BUILD=1`) | không có, cổng bản quyền tắt (đúng thiết kế `runStartupLicenseGate`) | cuộn bảng, Pipeline, ảnh các màn |

**Vì sao cần gói dev:** gói release bật cổng bản quyền ngay khi mở (`preventClose`): Esc và bấm nền không đóng được, nên không cuộn được bảng phía sau nếu chưa đăng nhập tài khoản thật. Tài khoản đó thuộc chủ, bot không dùng.

### Màn đăng nhập Supabase (gói release)

Nạp đúng cấu hình: hộp "Bản quyền & Quản lý HWID" hiện form Email/Mật khẩu/"Đăng nhập", badge "Cần kích hoạt"; **không có banner "Chưa cấu hình máy chủ bản quyền"**. Ảnh: `screens/rs59/login-{light,dark}-{1280x800,960x600}.png`. Chưa đăng nhập thật nên chưa biết đăng nhập có qua và vào được app không.

### Khởi động (median của 5 lần ấm, lần 0 tách riêng)

Mốc "cửa sổ": từ lúc chạy runner tới khi có cửa sổ X 1280x800 (poll 20 ms). Mốc "bảng có dữ liệu": quay x11grab 30 fps, tính từ khung vẽ đầu tới khung bảng khách đúng với khung cuối (±33 ms). Không có sudo nên không xả được page cache: **lần 0 không phải khởi động nguội thật**, chỉ là lần chạy đầu sau khi dựng gói.

| Gói, lúc đo | load1 | Lần 0: cửa sổ / bảng | median cửa sổ | median bảng có dữ liệu | median CPU tiến trình tới cửa sổ |
|---|---|---|---|---|---|
| dev, máy rảnh nhất | 4,8 đến 5,1 | 850 ms / (chưa đo mốc bảng) | **529 ms** | (xem dưới) | 610 ms |
| dev | 6,5 đến 12,8 | 1.731 / 1.798 ms | 1.263 ms | 1.296 ms | 1.030 ms |
| dev | 14 đến 17,6 | 3.224 ms / (hỏng mốc) | 1.321 ms | 1.321 ms | 1.040 ms |
| release (có cổng bản quyền, bảng nằm sau hộp thoại) | 12 đến 14,5 | 1.642 / 2.675 ms | 1.272 ms | 1.438 ms | 1.120 ms |

- Bảng khách có dữ liệu ngay khi cửa sổ vẽ khung đầu: ở 12 lần đo có mốc bảng, bảng đủ dữ liệu sau cửa sổ 0 đến 67 ms (không thấy khung sườn skeleton lâu như bản gpui).
- **Mốc dưới 1 s: đạt khi máy rảnh (load ~5: cửa sổ 529 ms, bảng ≲ 600 ms), không đạt khi load từ 6,5 trở lên** (1,0 đến 1,8 s). Thời gian tường phụ thuộc mạnh vào tải; CPU cũng tăng theo tải do tranh chấp, nên không dùng CPU để thay mốc tường.
- Gói release chậm hơn dev khoảng 150 ms ở bảng có dữ liệu, nhưng hai nhóm đo ở tải khác nhau (12 đến 14,5 so với 6,5 đến 12,8), nên chưa kết luận cổng bản quyền tốn bao nhiêu.
- Cả 12 lần ở tải 4,8 đến 17,6; máy dùng chung với build của bot khác, chưa có phép đo ở tải dưới 4.

### Cuộn (gói dev, 1.800 khách, 450 deal; tải 15 đến 21 trong lúc đo)

Cách đo: xdotool cuộn bánh xe (20 cú mỗi lượt, cách 25 ms) trên cửa sổ app; quay x11grab 60 fps; "cập nhật" là khung khác khung liền trước; "khoảng cách" là thời gian giữa hai cập nhật. Bảng có phân trang (đầu trang hiện "50 / 1800 khách"). Đây là đo ngoài màn hình, có ffmpeg chạy cùng nên chỉ để so tương đối, không phải số fps của app.

| Cảnh (2 lần chạy) | cập nhật/giây | khoảng cách median | p95 | max | số khoảng > 50 ms |
|---|---|---|---|---|---|
| Bảng khách, lượt 1 (có nạp thêm trang) | 30 / 26 | 33 ms | 50 / 67 ms | 83 / 100 ms | 6 / 16 |
| Bảng khách, lượt 2 | 35 / 33 | 33 ms | 50 ms | 100 / 83 ms | 8 / 10 |
| Pipeline, cuộn dọc cột | 38 / 37 | 17 đến 33 ms | 50 ms | 67 / 83 ms | 1 / 3 |
| Pipeline, cuộn ngang bảng | 9 / 14 | 17 đến 33 ms | 517 đến 533 ms | 683 ms | 3 / 3 |

- Bảng khách và cột Pipeline: không thấy đứng quá 100 ms; thỉnh thoảng 50 đến 100 ms ở tải 15 đến 21 (6 đến 16 khoảng > 50 ms mỗi 7,5 giây). Chưa thấy giật rõ, nhưng cũng chưa đủ để nói 60 fps.
- **Cuộn ngang Pipeline chưa kết luận được:** bảng rộng hơn cửa sổ ở 1280 (cột "Đàm phán" bị cắt, 5 cột + "Khác"), nhưng khoảng 520 đến 680 ms không có cập nhật có thể là không có gì để cuộn thêm hoặc nút bánh xe ngang không tới app. Cần đo lại bằng thao tác tay hoặc thanh cuộn.

### Ảnh (dữ liệu giả)

`docs/v3/screens/rs59/`: `leads-`, `pipeline-` (gói dev) và `login-` (gói release), mỗi loại `light` (Daylight) và `dark` (Midnight), 1280x800 và 960x600. Midnight được bật bằng phiên dbus riêng mà portal báo `color-scheme=prefer-dark` (cài đặt desktop của chủ không bị đổi); app đọc scheme qua `settings portal`, `GTK_THEME` không có tác dụng. Điểm thấy trên ảnh: ở 960x600, nhãn trạng thái "Đang chăm sóc" xuống 2 dòng làm dòng cao hơn các dòng khác (`leads-light-960x600.png`).

### Chưa kiểm được

- Đăng nhập Supabase thật, cổng bản quyền sau đăng nhập, và mọi màn sau cổng trên gói release (cần tài khoản của chủ).
- Khởi động nguội thật (cần `sudo` để xả page cache); tải máy dưới 4; cuộn ngang Pipeline.
- Gói này dựng trên CachyOS (glibc 2.44, OpenSSL 4): `build.sh` tự cảnh báo chỉ chạy được trên hệ có OpenSSL 4. Gói Debian 13/Ubuntu 24.04 dựng trong container đã có ở #59 trước đó, không đo lại ở đây.
- Autostart `.desktop`: chưa bật công tắc để đọc file.
