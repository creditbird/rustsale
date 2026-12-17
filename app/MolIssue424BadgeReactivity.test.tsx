// RS #424: a Badge whose `tone` changes must repaint BOTH the label and the fill/text colours (the old body-level
// `const tone = props.tone` froze the first colour: "Đã ngắt" stayed green).
import { expect, open, test } from "nsh/test";

test("Badge: label and colours follow a reactive tone (success -> danger -> warning -> neutral -> success)", async () => {
  const app = await open("./harness/Issue424ReactivityApp.tsx", { width: 800, height: 600 });
  await app.waitFor("id:r424-badge");
  const snap = (label: string) => ({
    fill: app.viewStyle("id:r424-badge")?.backgroundColor,
    text: app.spanStyle(label).color,
  });
  expect(app.texts()).toContain("Đã kết nối");
  const ok = snap("Đã kết nối");
  expect(typeof ok.fill).toBe("string");

  await app.press("id:r424-down");
  await app.waitUntil(() => app.texts().includes("Đã ngắt"));
  const danger = snap("Đã ngắt");
  expect(danger.fill).not.toBe(ok.fill);
  expect(danger.text).not.toBe(ok.text);

  await app.press("id:r424-warn");
  await app.waitUntil(() => app.texts().includes("Chập chờn"));
  const warning = snap("Chập chờn");
  expect(warning.fill).not.toBe(danger.fill);
  expect(warning.fill).not.toBe(ok.fill);
  expect(warning.text).not.toBe(danger.text);

  await app.press("id:r424-neutral");
  await app.waitUntil(() => app.texts().includes("Chưa rõ"));
  const neutral = snap("Chưa rõ");
  expect(neutral.fill).not.toBe(warning.fill);
  expect(neutral.fill).not.toBe(ok.fill);
  expect(neutral.text).not.toBe(warning.text);

  await app.press("id:r424-up");
  await app.waitUntil(() => app.texts().includes("Đã kết nối"));
  const back = snap("Đã kết nối");
  expect(back.fill).toBe(ok.fill);
  expect(back.text).toBe(ok.text);
});

test("Tabs: switching `kind` at run time repaints the tab strip", async () => {
  const app = await open("./harness/Issue424ReactivityApp.tsx", { width: 800, height: 600 });
  await app.waitFor("id:r424-tab-a");
  const before = JSON.stringify([app.viewStyle("id:r424-tab-a"), app.layout("id:r424-tab-a")]);
  await app.press("id:r424-pill");
  await app.waitUntil(() => JSON.stringify([app.viewStyle("id:r424-tab-a"), app.layout("id:r424-tab-a")]) !== before);
  expect(app.texts()).toContain("Hai");
});
