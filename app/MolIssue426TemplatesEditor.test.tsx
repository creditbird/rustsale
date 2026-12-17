/**
 * RS #426 (Bổ sung 1) — Template editor: modal has a real height (no 0px Scroll on GTK4), the
 * Discord-style Markdown toolbar edits at the selection, CRM variable chips, Ctrl+B/I/K/E and the
 * three modes Soạn thảo / Chia đôi / Xem trước with a live `<TextView markdown>` preview.
 */
import { expect, test } from "nsh/test";
import { Templates } from "./stores/coreBridge";
import {
  applyCodeBlock,
  applyInline,
  applyLine,
  applyLink,
  applyMarkdown,
  insertToken,
} from "./stores/markdownEdit";
import { EDITOR_SHORTCUTS, MARKDOWN_TOOLS, TEMPLATE_VARIABLES, type Template } from "./screens/TemplatesScreen";
import { Demo } from "./test/demoHarness";
import { openTestApp, startTestCore } from "./test/testCore";
import { eventually } from "./testing";

function isolatedDir(tag: string): string {
  return `/tmp/rs-426-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

test("#426 markdownEdit: inline marks wrap, unwrap and insert placeholders", () => {
  expect(applyInline("Xin chào", 0, 3, "bold")).toEqual({ value: "**Xin** chào", start: 2, end: 5 });
  // Second press with the selection inside the markers unwraps.
  expect(applyInline("**Xin** chào", 2, 5, "bold").value).toBe("Xin chào");
  // Selection that includes the markers unwraps too.
  expect(applyInline("**Xin** chào", 0, 7, "bold").value).toBe("Xin chào");
  expect(applyInline("a", 0, 1, "italic").value).toBe("*a*");
  // Italic inside bold adds its own pair; pressing again removes only the italic.
  expect(applyInline("**a**", 2, 3, "italic").value).toBe("***a***");
  expect(applyInline("***a***", 3, 4, "italic").value).toBe("**a**");
  expect(applyInline("*a*", 1, 2, "italic").value).toBe("a");
  expect(applyInline("a", 0, 1, "underline").value).toBe("__a__");
  expect(applyInline("a", 0, 1, "strike").value).toBe("~~a~~");
  expect(applyInline("a", 0, 1, "code").value).toBe("`a`");
  // A caret inserts a placeholder (with a space after text) and selects it.
  const caret = applyInline("Xin chào", 8, 8, "bold");
  expect(caret.value).toBe("Xin chào **văn bản đậm**");
  expect(caret.value.slice(caret.start, caret.end)).toBe("văn bản đậm");
  expect(applyInline("", 0, 0, "strike").value).toBe("~~gạch ngang~~");
  // Out-of-range or reversed selections are clamped.
  expect(applyInline("ab", 9, -3, "bold").value).toBe("**ab**");
});

test("#426 markdownEdit: line prefixes (heading, list, numbered, quote) toggle per line", () => {
  expect(applyLine("Tiêu đề", 0, 0, "h1").value).toBe("# Tiêu đề");
  expect(applyLine("# Tiêu đề", 0, 0, "h1").value).toBe("Tiêu đề");
  expect(applyLine("# Tiêu đề", 0, 0, "h2").value).toBe("## Tiêu đề");
  expect(applyLine("a\nb\nc", 0, 5, "bullet").value).toBe("- a\n- b\n- c");
  expect(applyLine("- a\n- b", 0, 7, "bullet").value).toBe("a\nb");
  expect(applyLine("a\nb\nc", 0, 5, "numbered").value).toBe("1. a\n2. b\n3. c");
  expect(applyLine("1. a\n2. b", 0, 9, "numbered").value).toBe("a\nb");
  expect(applyLine("a\nb", 2, 3, "quote").value).toBe("a\n> b");
  // A caret stays a caret on its line.
  expect(applyLine("abc", 3, 3, "h1")).toEqual({ value: "# abc", start: 5, end: 5 });
  const empty = applyLine("", 0, 0, "bullet");
  expect(empty.value).toBe("- Mục danh sách");
  expect(empty.value.slice(empty.start, empty.end)).toBe("Mục danh sách");
});

test("#426 markdownEdit: code block, link and token insertion", () => {
  expect(applyCodeBlock("", 0, 0).value).toBe("```\nmã\n```");
  expect(applyCodeBlock("a b", 2, 3).value).toBe("a \n```\nb\n```");
  const link = applyLink("xem trang", 4, 9);
  expect(link.value).toBe("xem [trang](https://example.com)");
  expect(link.value.slice(link.start, link.end)).toBe("https://example.com");
  expect(applyLink("https://x.vn/a", 0, 14).value).toBe("[Tên liên kết](https://x.vn/a)");
  expect(insertToken("Chào", 4, 4, "{{ten_khach}}").value).toBe("Chào {{ten_khach}}");
  expect(insertToken("Chào X", 5, 6, "{{ten_khach}}").value).toBe("Chào {{ten_khach}}");
  expect(applyMarkdown("x", 0, 1, "bold").value).toBe("**x**");
});

test("#426 templates: toolbar, variable chips and shortcut table cover the Discord set", () => {
  expect(MARKDOWN_TOOLS.map((t) => t.action)).toEqual([
    "bold", "italic", "underline", "strike", "h1", "h2", "bullet", "numbered", "quote", "code", "codeblock", "link",
  ]);
  const tokens = TEMPLATE_VARIABLES.map((v) => v.token) as string[];
  for (const t of ["{{ten_khach}}", "{{cong_ty}}", "{{so_dien_thoai}}", "{{email}}"]) expect(tokens.includes(t)).toBe(true);
  expect(EDITOR_SHORTCUTS).toEqual({ "mod+b": "bold", "mod+i": "italic", "mod+k": "link", "mod+e": "code" });
});

for (const scheme of ["light", "dark"] as const) {
  test(`#426 (${scheme}): "Thêm mẫu" modal has a real height and the editor works end to end`, async () => {
    const dir = isolatedDir(`tpl-${scheme}`);
    await Demo.prepare(dir);
    await startTestCore(dir);
    await Demo.seed();

    const app = await openTestApp({ colorScheme: scheme, platform: "linux", width: 1280, height: 900 });
    await app.press("id:nav-template_center");
    await app.waitFor("id:tpl-add");
    await app.press("id:tpl-add");
    await app.waitFor("id:tpl-name");

    // Fields: Tên / Thư mục / Kênh (4 channels); Tiêu đề only for email.
    expect(app.shows("id:tpl-name")).toBe(true);
    expect(app.shows("id:tpl-folder")).toBe(true);
    for (const ch of ["zalo", "facebook", "whatsapp", "email"]) expect(app.shows(`id:tpl-channel-${ch}`)).toBe(true);
    expect(app.shows("id:tpl-subject")).toBe(false);
    await app.press("id:tpl-channel-email");
    await app.waitFor("id:tpl-subject");

    // The body field and the preview get a real size: a collapsed Scroll would report 0px.
    const body = app.layout("id:tpl-body");
    expect(body !== null && body.height > 40).toBe(true);
    const preview = app.layout("id:tpl-markdown-preview");
    expect(preview !== null && preview.height > 0).toBe(true);

    // All toolbar buttons and variable chips are on screen.
    for (const t of MARKDOWN_TOOLS) expect(app.shows(`id:tpl-md-${t.id}`)).toBe(true);
    for (const v of TEMPLATE_VARIABLES) expect(app.shows(`id:tpl-var-${v.key}`)).toBe(true);

    // Shortcuts act on the focused body field.
    await app.type("id:tpl-name", `Mẫu #426 ${scheme}`);
    await app.type("id:tpl-body", "Xin chào");
    await app.keyboard.press("mod+b");
    await eventually(async () => (app.value("id:tpl-body") ?? "").includes("**văn bản đậm**"));
    await app.keyboard.press("mod+i");
    await app.keyboard.press("mod+e");
    await app.keyboard.press("mod+k");
    await eventually(async () => (app.value("id:tpl-body") ?? "").includes("](https://example.com)"));
    const typed = app.value("id:tpl-body") ?? "";
    expect(typed).toContain("`");
    expect(typed).toContain("*");

    // Toolbar buttons and variable chips, each from a clean body with the caret at the end.
    const fresh = async (text: string) => {
      await app.clear("id:tpl-body");
      await app.type("id:tpl-body", text);
    };
    await fresh("Xin chào");
    await app.press("id:tpl-md-strike");
    expect(app.value("id:tpl-body")).toBe("Xin chào ~~gạch ngang~~");
    await fresh("Xin chào");
    await app.press("id:tpl-md-underline");
    expect(app.value("id:tpl-body")).toBe("Xin chào __gạch chân__");
    await fresh("Xin chào");
    await app.press("id:tpl-md-quote");
    expect(app.value("id:tpl-body")).toBe("> Xin chào");
    await fresh("Xin chào");
    await app.press("id:tpl-md-h2");
    expect(app.value("id:tpl-body")).toBe("## Xin chào");
    await fresh("Xin chào");
    await app.press("id:tpl-md-codeblock");
    expect(app.value("id:tpl-body")).toBe("Xin chào\n```\nmã\n```");
    await fresh("Xin chào");
    await app.press("id:tpl-var-ten_khach");
    expect(app.value("id:tpl-body")).toBe("Xin chào {{ten_khach}}");
    await app.press("id:tpl-var-so_dien_thoai");
    expect(app.value("id:tpl-body")).toBe("Xin chào {{ten_khach}} {{so_dien_thoai}}");

    // Three modes: Soạn thảo / Chia đôi / Xem trước.
    await app.press("id:tpl-mode-edit");
    await app.waitFor("id:tpl-markdown-preview", { state: "gone" });
    await app.press("id:tpl-mode-preview");
    await app.waitFor("id:tpl-body", { state: "gone" });
    await app.waitFor("id:tpl-markdown-preview");
    await app.press("id:tpl-mode-split");
    await app.waitFor("id:tpl-body");
    await app.waitFor("id:tpl-markdown-preview");
    expect(app.texts().some((t) => t.includes("Chia đôi"))).toBe(true);

    await app.type("id:tpl-subject", "Báo giá {{cong_ty}}");
    await app.press("id:tpl-save");
    await eventually(async () =>
      ((await Templates.list(null)) as Template[]).some((t) => t.name === `Mẫu #426 ${scheme}`),
    );
    const saved = ((await Templates.list(null)) as Template[]).find((t) => t.name === `Mẫu #426 ${scheme}`)!;
    expect(saved.channel).toBe("email");
    expect(saved.content).toContain("{{so_dien_thoai}}");
  });
}
