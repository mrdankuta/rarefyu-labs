import { expect, test, type Locator, type Page } from "@playwright/test";

// Live-server spec (DRIVER=local API + vite web), see docs/labs-platform/local-run.md:
//   (start the API with MAX_WORKSPACES_PER_IP=500 MAX_WORKSPACES_PER_OWNER=500 MAX_WORKSPACES_GLOBAL=500
//    RATE_CREATE_SESSION_BURST=1000 RATE_CREATE_SESSION_PER_MIN=1000: every test opens its own workspace)
//   E2E_BASE_URL=http://localhost:5641 bunx playwright test file-explorer --workers=1
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");

async function openLab(page: Page) {
  await page.addInitScript(() => {
    try { localStorage.setItem("rfy_layout", "classic"); localStorage.setItem("rfy_autosave", "0"); } catch { /* blocked */ }
  });
  await page.goto(`${base}/`);
  // vite dev hydrates late: a click before that does nothing, so retry it
  await expect(async () => {
    await page.getByRole("button", { name: /Open a playground/ }).click();
    await page.waitForURL(/\/lab\//, { timeout: 4000 });
  }).toPass({ timeout: 25000 });
  await page.locator(".dock").waitFor();
  await page.locator(".files [role=tree]").waitFor();
  return page.url().split("/").pop()!;
}
const put = async (page: Page, id: string, path: string, content = "") => {
  const r = await page.evaluate(([id, path, content]) => fetch(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, content }) }).then(async (r) => `${r.status} ${await r.text()}`), [id, path, content]);
  expect(r, `PUT ${path}`).toMatch(/^200 /);
};
const mkdir = (page: Page, id: string, path: string) =>
  page.evaluate(([id, path]) => fetch(`/api/playgrounds/${id}/files/mkdir`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).then((r) => r.status), [id, path]);
const read = (page: Page, id: string, path: string) =>
  page.evaluate(([id, path]) => fetch(`/api/playgrounds/${id}/files/content?path=${encodeURIComponent(path)}`).then(async (r) => (r.ok ? (await r.json()).content : `HTTP ${r.status}`)), [id, path]);
const paths = (page: Page, id: string) =>
  page.evaluate((id) => fetch(`/api/playgrounds/${id}/tree`).then((r) => r.json()).then((b) => b.entries.map((e: { path: string }) => e.path) as string[]), id);
const row = (page: Page, p: string) => page.locator(`.files .tr[data-path="${p}"]`);
/** Native HTML5 drag-and-drop under Playwright occasionally loses a drop when the 5 s tree poll re-renders mid-gesture: retry the gesture until its effect shows. */
async function drag(page: Page, from: string, to: Locator, done: Locator) {
  await expect(async () => {
    await row(page, from).dragTo(to);
    await expect(done).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 20000 });
}
const tree = (page: Page) => page.locator(".files [role=tree]");

test.describe("file explorer", () => {
  test("nested create: a/b/c.txt makes the folders; Esc cancels; a clash is refused inline", async ({ page }) => {
    const id = await openLab(page);
    await page.getByRole("button", { name: "new file" }).click();
    const input = page.getByLabel("new file name");
    await input.fill("a/b/c.txt");
    await input.press("Enter");
    await expect(row(page, "a/b/c.txt")).toBeVisible();
    await expect(row(page, "a")).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator(".edtabs, .edt").getByText("c.txt").first()).toBeVisible();
    expect(await paths(page, id)).toEqual(expect.arrayContaining(["a", "a/b", "a/b/c.txt"]));

    await page.getByRole("button", { name: "new file" }).click();
    await page.getByLabel("new file name").fill("../evil");
    await page.getByLabel("new file name").press("Enter");
    await expect(page.getByRole("alert")).toContainText(/not allowed/);
    await page.getByLabel("new file name").press("Escape");
    await expect(page.getByLabel("new file name")).toHaveCount(0);

    // clash with an existing file: refused, not overwritten
    await put(page, id, "keep.txt", "KEEP");
    await expect(row(page, "keep.txt")).toBeVisible({ timeout: 15000 });
    await page.locator(".files .root").click(); // the root, not the folder the last file opened in
    await page.getByRole("button", { name: "new file" }).click();
    await page.getByLabel("new file name").fill("keep.txt");
    await page.getByLabel("new file name").press("Enter");
    await expect(page.getByRole("alert")).toContainText(/already exists/);
    expect(await read(page, id, "keep.txt")).toBe("KEEP");
  });

  test("new folder is a real empty folder (no .gitkeep), nested names create parents", async ({ page }) => {
    const id = await openLab(page);
    await page.getByRole("button", { name: "new folder" }).click();
    await page.getByLabel("new folder name").fill("empty/inner");
    await page.getByLabel("new folder name").press("Enter");
    await expect(row(page, "empty/inner")).toBeVisible();
    const p = await paths(page, id);
    expect(p).toEqual(expect.arrayContaining(["empty", "empty/inner"]));
    expect(p.some((x) => x.includes(".gitkeep"))).toBe(false);
    // a new file with a folder selected lands inside it
    await row(page, "empty/inner").click();
    await page.getByRole("button", { name: "new file" }).click();
    await page.getByLabel("new file name").fill("note.md");
    await page.getByLabel("new file name").press("Enter");
    await expect(row(page, "empty/inner/note.md")).toBeVisible();
  });

  test("drag a file onto a folder moves it; the open tab follows with its unsaved edit", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "top.txt", "ORIGINAL");
    await mkdir(page, id, "docs");
    await expect(row(page, "docs")).toBeVisible({ timeout: 15000 });
    await expect(row(page, "top.txt")).toBeVisible();
    await row(page, "top.txt").click();
    await page.locator(".cm-content").click();
    await page.keyboard.type("-EDITED");
    await expect(page.locator(".edt .d.dirty")).toHaveCount(1);

    await drag(page, "top.txt", row(page, "docs"), row(page, "docs/top.txt"));
    await expect(row(page, "top.txt")).toHaveCount(0);
    expect(await read(page, id, "top.txt")).toMatch(/HTTP 404/);
    expect(await read(page, id, "docs/top.txt")).toBe("ORIGINAL");
    // same tab, still dirty, still holds the edit; saving writes to the NEW path (and never recreates the old one)
    await expect(page.locator(".edt .d.dirty")).toHaveCount(1);
    await expect(page.locator(".cm-content")).toContainText("-EDITED");
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+s");
    await expect.poll(() => read(page, id, "docs/top.txt")).toContain("-EDITED");
    expect(await read(page, id, "top.txt")).toMatch(/HTTP 404/);
    await expect(row(page, "docs/top.txt")).toHaveClass(/sel/);
  });

  test("drag to the root area, hover-expand a closed folder, folder into itself is refused", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "src/deep/x.txt", "X");
    await mkdir(page, id, "other");
    await expect(row(page, "src")).toBeVisible({ timeout: 15000 });
    // collapse src, then hover-drag a file over it: it opens by itself
    if ((await row(page, "src").getAttribute("aria-expanded")) === "true") await row(page, "src").click();
    await expect(row(page, "src")).toHaveAttribute("aria-expanded", "false");
    await put(page, id, "loose.txt", "L");
    await expect(row(page, "loose.txt")).toBeVisible({ timeout: 15000 });
    const box = (await row(page, "src").boundingBox())!;
    const from = (await row(page, "loose.txt").boundingBox())!;
    await page.mouse.move(from.x + 30, from.y + 10);
    await page.mouse.down();
    await page.mouse.move(box.x + 30, box.y + 10, { steps: 8 });
    await page.mouse.move(box.x + 32, box.y + 12, { steps: 3 });
    await expect(row(page, "src")).toHaveClass(/drop/);
    await expect(row(page, "src")).toHaveAttribute("aria-expanded", "true", { timeout: 4000 });
    await page.mouse.up();
    await expect(row(page, "src/loose.txt")).toBeVisible({ timeout: 10000 });

    // back out to the root by dropping on the workspace-root label
    await drag(page, "src/loose.txt", page.locator(".files .root"), row(page, "loose.txt"));
    expect(await read(page, id, "loose.txt")).toBe("L");

    // a folder cannot go into itself or its own subfolder: nothing changes
    await row(page, "src").dragTo(row(page, "src/deep"));
    await page.waitForTimeout(400);
    expect(await paths(page, id)).toEqual(expect.arrayContaining(["src", "src/deep", "src/deep/x.txt"]));
    expect(await paths(page, id)).not.toContain("src/deep/src");
  });

  test("a name clash is refused with a message and nothing is overwritten", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "one/same.txt", "FIRST");
    await put(page, id, "two/same.txt", "SECOND");
    await expect(row(page, "two")).toBeVisible({ timeout: 15000 });
    for (const d of ["one", "two"]) if ((await row(page, d).getAttribute("aria-expanded")) !== "true") await row(page, d).click();
    await expect(row(page, "two/same.txt")).toBeVisible();
    await row(page, "one/same.txt").dragTo(row(page, "two"));
    await expect(page.getByRole("status").filter({ hasText: /already has “same.txt”/ })).toBeVisible({ timeout: 8000 });
    expect(await read(page, id, "one/same.txt")).toBe("FIRST");
    expect(await read(page, id, "two/same.txt")).toBe("SECOND");
  });

  test("multi-select with Ctrl and Shift, multi-drag and multi-delete", async ({ page }) => {
    const id = await openLab(page);
    for (const n of ["a.txt", "b.txt", "c.txt", "d.txt"]) await put(page, id, n, n);
    await mkdir(page, id, "box");
    await expect(row(page, "d.txt")).toBeVisible({ timeout: 15000 });
    await row(page, "a.txt").click();
    await row(page, "c.txt").click({ modifiers: ["Shift"] });
    for (const n of ["a.txt", "b.txt", "c.txt"]) await expect(row(page, n)).toHaveAttribute("aria-selected", "true");
    await expect(row(page, "d.txt")).toHaveAttribute("aria-selected", "false");
    await row(page, "b.txt").click({ modifiers: ["Control"] });
    await expect(row(page, "b.txt")).toHaveAttribute("aria-selected", "false");
    await row(page, "b.txt").click({ modifiers: ["Control"] });

    await drag(page, "b.txt", row(page, "box"), row(page, "box/a.txt"));
    for (const n of ["a.txt", "b.txt", "c.txt"]) await expect(row(page, `box/${n}`)).toBeVisible({ timeout: 10000 });
    await expect(row(page, "d.txt")).toBeVisible();

    await row(page, "box/a.txt").click();
    await row(page, "box/c.txt").click({ modifiers: ["Shift"] });
    await page.keyboard.press("Delete");
    const dlg = page.getByRole("alertdialog");
    await expect(dlg).toContainText(/Delete/);
    await dlg.getByRole("button", { name: "Delete" }).click();
    await expect(row(page, "box/a.txt")).toHaveCount(0);
    await expect(row(page, "box/c.txt")).toHaveCount(0);
    expect(await paths(page, id)).toContain("d.txt");
  });

  test("delete asks first (folders say everything inside goes); Cancel and Esc keep it", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "gone/inner/f.txt", "F");
    await expect(row(page, "gone")).toBeVisible({ timeout: 15000 });
    await row(page, "gone").click();
    await page.keyboard.press("Delete");
    const dlg = page.getByRole("alertdialog");
    await expect(dlg).toContainText("everything inside");
    await page.keyboard.press("Escape");
    await expect(dlg).toHaveCount(0);
    expect(await paths(page, id)).toContain("gone/inner/f.txt");
    await page.keyboard.press("Delete");
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    expect(await paths(page, id)).toContain("gone");
    await page.keyboard.press("Delete");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(row(page, "gone")).toHaveCount(0);
    expect(await paths(page, id)).not.toContain("gone");
  });

  test("deleting an open file closes its tab", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "bye.txt", "bye");
    await expect(row(page, "bye.txt")).toBeVisible({ timeout: 15000 });
    await row(page, "bye.txt").click();
    await expect(page.locator(".edt").getByText("bye.txt").first()).toBeVisible();
    await row(page, "bye.txt").click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Delete/ }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click();
    await expect(row(page, "bye.txt")).toHaveCount(0);
    await expect(page.locator(".edt .d", { hasText: "bye.txt" })).toHaveCount(0);
  });

  test("context menu: New file / New folder in the folder, Rename, Copy path, Download, Move to…", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const id = await openLab(page);
    await mkdir(page, id, "ctx");
    await mkdir(page, id, "dest");
    await put(page, id, "ctx/old.txt", "OLD");
    await expect(row(page, "ctx")).toBeVisible({ timeout: 15000 });
    await row(page, "ctx").click({ button: "right" });
    const menu = page.getByRole("menu", { name: "file actions" });
    await expect(menu.getByRole("menuitem")).toHaveText([/New file/, /New folder/, /Rename/, /Move to/, /Delete/, /Copy path/, /Download as \.zip/]);
    await menu.getByRole("menuitem", { name: "New file" }).click();
    await page.getByLabel("new file name").fill("made.txt");
    await page.getByLabel("new file name").press("Enter");
    await expect(row(page, "ctx/made.txt")).toBeVisible();

    await row(page, "ctx/old.txt").click({ button: "right" });
    await page.getByRole("menuitem", { name: /Copy path/ }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("ctx/old.txt");

    await row(page, "ctx/old.txt").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Download" })).toHaveAttribute("href", /\/files\/download|download/);
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);

    await row(page, "ctx/old.txt").click({ button: "right" });
    await page.getByRole("menuitem", { name: /Rename/ }).click();
    await page.getByLabel("rename").fill("new.txt");
    await page.getByLabel("rename").press("Enter");
    await expect(row(page, "ctx/new.txt")).toBeVisible();
    expect(await read(page, id, "ctx/new.txt")).toBe("OLD");

    // the non-drag way to move (keyboard and touch)
    await row(page, "ctx/new.txt").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to…" }).click();
    const mv = page.getByRole("dialog", { name: "move to folder" });
    await expect(mv.getByRole("button", { name: /^ctx/ })).toBeDisabled(); // already there
    await mv.getByRole("button", { name: /^dest/ }).click();
    await expect(row(page, "dest/new.txt")).toBeVisible({ timeout: 10000 });
    // right-click on empty tree space: only New file / New folder
    await page.locator(".files .tree").click({ button: "right", position: { x: 8, y: 300 } });
    await expect(menu.getByRole("menuitem")).toHaveText([/New file/, /New folder/]);
  });

  test("keyboard: arrows move and expand, Enter opens, F2 renames, Delete deletes; ARIA tree roles", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "kd/inner.txt", "I");
    await put(page, id, "zz.txt", "Z");
    await expect(row(page, "zz.txt")).toBeVisible({ timeout: 15000 });
    await expect(tree(page)).toHaveAttribute("aria-multiselectable", "true");
    await expect(row(page, "kd")).toHaveAttribute("aria-level", "1");
    // collapse via keyboard
    await row(page, "kd").focus();
    if ((await row(page, "kd").getAttribute("aria-expanded")) === "true") await page.keyboard.press("ArrowLeft");
    await expect(row(page, "kd")).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("ArrowRight");
    await expect(row(page, "kd")).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("ArrowRight"); // into the folder
    await expect(row(page, "kd/inner.txt")).toBeFocused();
    await expect(row(page, "kd/inner.txt")).toHaveAttribute("aria-level", "2");
    await page.keyboard.press("ArrowLeft"); // back to the parent
    await expect(row(page, "kd")).toBeFocused();
    await page.keyboard.press("End");
    await expect(row(page, "zz.txt")).toBeFocused();
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter"); // open the focused file
    await expect(page.locator(".edt").getByText("AGENTS.md").first()).toBeVisible(); // the editor finishes opening (and may take focus) first

    await row(page, "zz.txt").focus();
    await page.keyboard.press("F2");
    await expect(page.getByLabel("rename")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("rename")).toHaveCount(0);
    await expect(row(page, "zz.txt")).toBeFocused();
    await page.keyboard.press("F2");
    await page.getByLabel("rename").fill("yy.txt");
    await page.keyboard.press("Enter");
    await expect(row(page, "yy.txt")).toBeVisible();
    expect(await read(page, id, "yy.txt")).toBe("Z");

    await row(page, "yy.txt").focus();
    await page.keyboard.press("Delete");
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete" }).press("Enter");
    await expect(row(page, "yy.txt")).toHaveCount(0);
  });

  test("rename: clash refused inline; a slash is explained; the open tab keeps up", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "r1.txt", "R1");
    await put(page, id, "r2.txt", "R2");
    await expect(row(page, "r2.txt")).toBeVisible({ timeout: 15000 });
    await row(page, "r1.txt").click();
    await row(page, "r1.txt").focus();
    await page.keyboard.press("F2");
    await page.getByLabel("rename").fill("r2.txt");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toContainText(/already exists/);
    await page.getByLabel("rename").fill("sub/r1.txt");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alert")).toContainText(/drag it onto a folder|Move to/);
    await page.getByLabel("rename").fill("renamed.txt");
    await page.keyboard.press("Enter");
    await expect(row(page, "renamed.txt")).toBeVisible();
    await expect(page.locator(".edt").getByText("renamed.txt").first()).toBeVisible();
    expect(await read(page, id, "r2.txt")).toBe("R2");
  });

  test("Esc cancels a drag in progress", async ({ page }) => {
    const id = await openLab(page);
    await put(page, id, "esc.txt", "E");
    await mkdir(page, id, "target");
    await expect(row(page, "esc.txt")).toBeVisible({ timeout: 15000 });
    const a = (await row(page, "esc.txt").boundingBox())!, b = (await row(page, "target").boundingBox())!;
    await page.mouse.move(a.x + 30, a.y + 10);
    await page.mouse.down();
    await page.mouse.move(b.x + 30, b.y + 10, { steps: 8 });
    await expect(row(page, "target")).toHaveClass(/drop/);
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForTimeout(500);
    await expect(row(page, "target")).not.toHaveClass(/drop/);
    expect(await paths(page, id)).toContain("esc.txt");
    expect(await paths(page, id)).not.toContain("target/esc.txt");
  });

  test("hostile names never reach disk (typed in the explorer and sent straight to the API)", async ({ page }) => {
    const id = await openLab(page);
    for (const bad of ["../x", "a/../../x", "a//b", "a\\b"]) {
      await page.getByRole("button", { name: "new folder" }).click();
      await page.getByLabel("new folder name").fill(bad);
      await page.getByLabel("new folder name").press("Enter");
      await expect(page.getByRole("alert")).toBeVisible();
      await page.getByLabel("new folder name").press("Escape");
    }
    const codes = await page.evaluate((id) => Promise.all(["../x", "/etc/x", ".hid", "a/../../y"].map((path) =>
      fetch(`/api/playgrounds/${id}/files/mkdir`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path }) }).then((r) => r.status))), id);
    expect(codes).toEqual([400, 400, 400, 400]);
    const p = await paths(page, id);
    expect(p.some((x) => /x$|y$|hid/.test(x) && x !== "index.html")).toBe(false);
  });

  test("desktop upload by drop still works (onto a folder row)", async ({ page }) => {
    const id = await openLab(page);
    await mkdir(page, id, "up");
    await expect(row(page, "up")).toBeVisible({ timeout: 15000 });
    const dt = await page.evaluateHandle(() => {
      const d = new DataTransfer();
      d.items.add(new File(["hello from the laptop"], "laptop.txt", { type: "text/plain" }));
      return d;
    });
    await row(page, "up").dispatchEvent("dragover", { dataTransfer: dt });
    await row(page, "up").dispatchEvent("drop", { dataTransfer: dt });
    await expect(row(page, "up/laptop.txt")).toBeVisible({ timeout: 15000 });
    expect(await read(page, id, "up/laptop.txt")).toBe("hello from the laptop");
  });
});
