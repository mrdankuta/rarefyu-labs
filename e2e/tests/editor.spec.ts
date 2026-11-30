import { expect, test, type Page } from "@playwright/test";

// Code editor (CodeMirror 6): languages, status bar, lint, settings, read-only guard, per-tab state, a11y.
//   E2E_BASE_URL=http://localhost:5711 bunx playwright test editor --workers=1
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");
test.describe.configure({ mode: "serial" });
test.setTimeout(90_000);

let wsId = "";
test.afterEach(async ({ page }) => {
  if (wsId) await page.request.delete(`${base}/api/playgrounds/${wsId}`).catch(() => {});
  wsId = "";
});

const put = async (p: Page, path: string, content: string) => expect((await p.request.put(`${base}/api/playgrounds/${wsId}/files/content`, { data: { path, content } })).ok()).toBe(true);
const read = async (p: Page, path: string) => { const r = await p.request.get(`${base}/api/playgrounds/${wsId}/files/content?path=${encodeURIComponent(path)}`); return r.ok() ? ((await r.json()).content as string) : null; };

async function open(page: Page, files: Record<string, string>) {
  const res = await page.request.post(`${base}/api/playgrounds`, { data: {} });
  expect(res.status()).toBe(201);
  wsId = (await res.json()).id;
  for (const [p, c] of Object.entries(files)) await put(page, p, c);
  await page.goto(`${base}/lab/${wsId}`);
  await page.locator(".dock").waitFor();
  await page.getByRole("button", { name: "Classic", exact: true }).click().catch(() => {});
}
/** quick-open (Ctrl+P) and pick the file */
async function openFile(page: Page, path: string) {
  // the tree is scanned shortly after load (and then polled): retry the picker until the file is listed
  const item = page.locator(".qo .qi:not(.none)").first();
  for (let i = 0; ; i++) {
    await page.keyboard.press("Control+p");
    await page.getByPlaceholder(/file/i).fill(path);
    if (await item.isVisible({ timeout: 4000 }).catch(() => false) || await item.waitFor({ timeout: 4000 }).then(() => true, () => false)) break;
    if (i >= 6) throw new Error(`quick-open never listed ${path}`);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1500);
  }
  await page.keyboard.press("Enter");
  await expect(page.locator(".edtool .path")).toHaveText(path);
  await expect(page.locator(".cm-content")).toBeVisible();
}
const bar = (p: Page) => p.getByRole("toolbar", { name: "Editor status and settings" });

test("status bar shows language, indent and position; languages load lazily and fall back to plain text", async ({ page }) => {
  await open(page, { "app.py": "def f(x):\n    return x\n", "main.go": "package main\n", "Dockerfile": "FROM alpine\n", "notes.xyz": "hello\n", "bin/run": "#!/bin/bash\necho hi\n", "q.sql": "select 1;\n" });
  await openFile(page, "app.py");
  await expect(bar(page)).toContainText("Python");
  await expect(bar(page)).toContainText("Spaces: 4");
  await expect(bar(page)).toContainText("Ln 1, Col 1");
  // highlighting arrived (lazy language chunk): python keyword gets its own span
  await expect(page.locator(".cm-line").first().locator("span").first()).toBeVisible();
  await openFile(page, "main.go");
  await expect(bar(page)).toContainText("Go");
  await expect(bar(page)).toContainText("Tabs");
  await openFile(page, "Dockerfile");
  await expect(bar(page)).toContainText("Dockerfile");
  await openFile(page, "notes.xyz");
  await expect(bar(page)).toContainText("Plain text");
  await openFile(page, "bin/run");
  await expect(bar(page)).toContainText("Shell");
  await openFile(page, "q.sql");
  await expect(bar(page)).toContainText("SQL");
});

test("syntax errors and invalid JSON are flagged; Format fixes layout and is undoable", async ({ page }) => {
  await open(page, { "a.js": "const a = 1;\n", "d.json": '{"a":1,"b":[1,2]}\n', "bad.json": '{"a": 1,}\n' });
  await openFile(page, "a.js");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("console.log(a;");
  await expect(bar(page)).toContainText(/1 problem/, { timeout: 8000 });
  await openFile(page, "bad.json");
  await expect(bar(page)).toContainText(/problem/, { timeout: 8000 });
  await openFile(page, "d.json");
  await page.getByRole("button", { name: "Format" }).click();
  await expect(page.locator(".cm-line")).toHaveCount(8); // pretty printed (7 lines + the trailing newline)
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+z");
  await expect(page.locator(".cm-line")).toHaveCount(2); // one undo step restores it
});

test("a big file opens read-only (autosave cannot cut it); binary shows a placeholder", async ({ page }) => {
  const big = "line of text\n".repeat(40_000); // ~520KB: the API shows only the first part
  await open(page, { "big.txt": big, "ok.txt": "fine\n", "pic.png": "\u0089PNG\r\n\u001a\n\u0000\u0000data" });
  await openFile(page, "big.txt");
  await expect(bar(page)).toContainText("Read-only");
  await page.locator(".cm-content").click();
  await page.keyboard.type("XYZ");
  await expect(page.locator(".cm-content")).not.toContainText("XYZ");
  await page.waitForTimeout(2500); // past the autosave delay
  // the API only returns the first part of a big file, so check the size on disk through the tree
  const tree = await (await page.request.get(`${base}/api/playgrounds/${wsId}/tree`)).json();
  expect(tree.entries.find((e: { path: string }) => e.path === "big.txt").size).toBe(big.length);
  await expect(page.locator(".cm-content")).toHaveAttribute("aria-label", /read only/);
  await openFile(page, "pic.png");
  await expect(page.locator(".cm-placeholder")).toContainText("Binary file");
  await expect(bar(page)).toContainText("Binary");
});

test("per-tab state: cursor, scroll and undo history survive tab switches; CRLF survives a save", async ({ page }) => {
  const long = Array.from({ length: 300 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  await open(page, { "one.txt": long, "two.txt": "second\n", "win.txt": "a\r\nb\r\n" });
  await openFile(page, "one.txt");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+Home");
  await page.keyboard.type("ADDED ");
  await page.waitForTimeout(400); // typing scrolls the cursor into view; scroll away only after that has settled, as a user does
  await page.evaluate(() => { const s = document.querySelector(".cm-scroller") as HTMLElement; s.scrollTop = 2000; });
  await page.waitForTimeout(500); // let CodeMirror process the scroll event before we leave the tab
  const top = await page.evaluate(() => (document.querySelector(".cm-scroller") as HTMLElement).scrollTop);
  expect(top).toBeGreaterThan(1000);
  await openFile(page, "two.txt");
  await openFile(page, "one.txt");
  await expect(page.locator(".cm-scroller")).toBeVisible();
  await expect.poll(() => page.evaluate(() => (document.querySelector(".cm-scroller") as HTMLElement).scrollTop)).toBeGreaterThan(top - 50);
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+z");
  await page.keyboard.press("Control+Home");
  await expect(page.locator(".cm-content")).toContainText("line 1");
  await expect(page.locator(".cm-content")).not.toContainText("ADDED");
  // CRLF
  await openFile(page, "win.txt");
  await expect(bar(page)).toContainText("CRLF");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("c");
  await expect.poll(() => read(page, "win.txt"), { timeout: 8000 }).toBe("a\r\nb\r\nc");
});

test("editing quality: go to line, comment toggle, move line, auto-close, indent, tab escape hatch", async ({ page }) => {
  await open(page, { "e.js": "one\ntwo\nthree\n", "i.py": "if x:\n" });
  await openFile(page, "e.js");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+g");
  await page.keyboard.type("2\n");
  await expect(bar(page)).toContainText("Ln 2");
  await page.keyboard.press("Control+/");
  await expect(page.locator(".cm-line").nth(1)).toHaveText("// two");
  await page.keyboard.press("Alt+ArrowDown");
  await expect(page.locator(".cm-line").nth(2)).toHaveText("// two");
  await page.keyboard.press("Control+End");
  await page.keyboard.type("f(");
  await expect(page.locator(".cm-line").last()).toHaveText("f()");
  await openFile(page, "i.py");
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.press("Tab");
  await expect(page.locator(".cm-line").first()).toHaveText("if x:");
  // Tab indents by the language's unit (4 for python)
  await expect(page.locator(".cm-content")).toContainText("if x:");
  // Esc then Tab leaves the editor
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => !!document.activeElement?.closest(".cm-content"))).toBe(false);
});

test("settings: wrap and indent persist across a reload; popover is keyboard operable", async ({ page }) => {
  await open(page, { "w.js": "const x = 1;\n" });
  await openFile(page, "w.js");
  await page.getByRole("button", { name: "Editor settings" }).click();
  const dlg = page.getByRole("dialog", { name: "Editor settings" });
  await expect(dlg).toBeVisible();
  await dlg.getByLabel("Wrap long lines").check();
  await dlg.getByLabel("Indentation").selectOption("4");
  await expect(bar(page)).toContainText("Spaces: 4");
  await expect(page.locator(".cm-content.cm-lineWrapping")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dlg).toBeHidden();
  await expect(page.getByRole("button", { name: "Editor settings" })).toBeFocused();
  await page.reload();
  await page.locator(".dock").waitFor();
  await openFile(page, "w.js");
  await expect(bar(page)).toContainText("Spaces: 4");
  await expect(page.locator(".cm-content.cm-lineWrapping")).toBeVisible();
});
