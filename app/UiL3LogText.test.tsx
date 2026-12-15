// Headless: the core's English campaign log never reaches the Zalo or Email screen as-is.
import { test } from "nsh/test";
import { vietnameseCampaignLog } from "./stores/campaignLog";
import { openTestApp, startTestCore } from "./test/testCore";

const dir = `/tmp/rustsale-v3-ui-l3-log-${Date.now()}`;

const has = (app: Awaited<ReturnType<typeof openEventApp>>, s: string) => app.texts().some((t) => t.includes(s));

async function openEventApp() {
  await startTestCore(dir);
  const app = await openTestApp({ entry: "./harness/EventApp.tsx" });
  await app.setViewport(1280, 800);
  return app;
}

test("the core's campaign messages map to Vietnamese sentences", () => {
  const cases: [string, string][] = [
    ["Message sent to Nguyễn An (uid-1)", "Đã gửi tin cho Nguyễn An (UID uid-1)."],
    ["Message sent to Nguyễn An (uid-1) (Mock)", "Đã gửi tin cho Nguyễn An (UID uid-1) (bản mô phỏng)."],
    ["Failed to send Zalo message to An (uid-1): ApiError", "Gửi tin Zalo cho An (UID uid-1) thất bại."],
    ["Session not found for IMEI: abc", "Không tìm thấy phiên đăng nhập Zalo cho tài khoản abc."],
    ["Campaign stopped due to error: Session not found", "Chiến dịch dừng vì lỗi; xem lịch sử gửi để biết chi tiết."],
    ["Connection refused (os error 111)", "Không kết nối được tới máy chủ; kiểm tra cấu hình và mạng."],
    ["Connection error: Connection refused (os error 111)", "Không kết nối được tới máy chủ; kiểm tra cấu hình và mạng."],
    ["No leads selected.", "Chưa chọn lead nào."],
    ["No leads selected; no emails were sent.", "Chưa chọn lead nào nên chưa gửi email nào."],
    ["Processed 1/2 leads", "Đã xử lý 1/2 lead."],
    ["Processed lead 1/5", "Đã xử lý 1/5 lead."],
    ["Outreach complete! Sent 2 messages out of 5 leads.", "Gửi xong: 2/5 lead đã nhận tin."],
    [
      "Outreach paused due to Zalo rate limit. Sent 2 messages out of 5 leads.",
      "Tạm dừng do giới hạn tần suất Zalo: đã gửi 2/5 lead.",
    ],
    [
      "[Zalo Rate Limit Warning] Zalo lookup/message limit reached (RateLimited). Pausing campaign...",
      "Zalo tạm giới hạn tần suất; chiến dịch tạm dừng để bảo vệ tài khoản.",
    ],
    ["Email outreach completed. 3 emails sent.", "Gửi email xong: 3 email đã gửi."],
    ["Successfully sent email to An (an@example.test)", "Đã gửi email cho An (an@example.test)."],
    ["Failed sending email to An (an@example.test): timeout", "Gửi email cho An (an@example.test) thất bại."],
    [
      "Failed sending email to An (an@example.test): error sending message\nCaused by:\n    Connection refused (os error 111)",
      "Gửi email cho An (an@example.test) thất bại.",
    ],
    ["SMTP server with ID 4 not found", "Không tìm thấy cấu hình SMTP #4."],
    ["Email template with ID 8 not found", "Không tìm thấy mẫu email #8."],
    ["Database lock error: poisoned", "Lỗi cơ sở dữ liệu khi xử lý chiến dịch; thử lại sau."],
    ["Skipping lead 'An' (ID 7): No valid email address", "Bỏ qua An (ID 7) vì chưa có email hợp lệ."],
    ["[Burst Limit] Sent 5 messages. Pausing 30 seconds to protect Zalo account...", "Đã gửi 5 tin; tạm nghỉ 30 giây để bảo vệ tài khoản Zalo…"],
    ["Skipped Zalo lookup for An (0901): Previously marked as BLOCKED_STRANGER", "Bỏ qua tra cứu Zalo cho An (0901) vì trước đó đã đánh dấu người lạ đã chặn."],
  ];
  for (const [input, expected] of cases) {
    const actual = vietnameseCampaignLog(input);
    if (actual !== expected) throw new Error(`${input}\n  expected: ${expected}\n  actual:   ${actual}`);
  }
  // Text the UI itself wrote is already Vietnamese and must pass through unchanged.
  const uiLines = ["Đang gửi 2/5 L2P", "Bắt đầu gửi tới 3 lead.", "Dòng log L2Q khi rời màn"];
  for (const line of uiLines) {
    if (vietnameseCampaignLog(line) !== line) throw new Error(`UI line changed: ${line}`);
  }
});

test("the Zalo and Email screens show the translated log", async () => {
  const app = await openEventApp();

  await app.press("id:nav-outreach");
  await app.waitFor("id:zalo-search");
  await app.press("id:emit-out-failed");
  await app.waitUntil(() => has(app, "Không tìm thấy phiên đăng nhập Zalo."));
  if (has(app, "Session not found")) throw new Error("the Zalo log still shows the core's English");

  await app.press("id:nav-email_outreach");
  await app.waitFor("id:email-search");
  await app.press("id:emit-email-log");
  await app.waitUntil(() => has(app, "Đã gửi email cho An (an@example.test)."));
  await app.press("id:emit-email-progress");
  await app.waitUntil(() => has(app, "Đã xử lý 1/2 lead."));
  await app.press("id:emit-email-complete");
  await app.waitUntil(() => has(app, "Gửi email xong: 2 email đã gửi."));
  for (const raw of ["Successfully sent email", "Processed 1/2 leads", "Email outreach completed"]) {
    if (has(app, raw)) throw new Error(`the email log still shows the core's English: ${raw}`);
  }
});
