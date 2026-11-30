import { mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Admin extend, pause/resume and reconcile (#77). Same stack as admin-destroy.spec.ts (docs/labs-platform/local-run.md).
// For the reconcile step to have something to remove, give the spec the API's PLAYGROUND_ROOT (local driver); without it
// the preview simply shows nothing to do. Sign-ups are rate limited (3/min): wait between runs.
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;
const admin = { authorization: `Bearer ${token}` };

async function signInAsAdmin(page: Page, request: APIRequestContext) {
  const email = `e2e-actions-admin-${run}@example.test`;
  const up = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(up.status(), await up.text()).toBe(200);
  expect((await request.post(`${base}/api/_test/user-flags`, { headers: admin, data: { email, role: "admin" } })).status()).toBe(200);
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await page.waitForURL(`${base}/admin`);
  return email;
}
const row = (page: Page, id: string) => page.locator(`[data-testid="admin-ws-row"][data-id="${id}"]`);

test("an admin extends a workspace, pauses and resumes creation, and reconciles with a preview", async ({ page, request, playwright }) => {
  const student = await playwright.request.newContext();
  const newcomer = await playwright.request.newContext();
  const violations: string[] = [];
  page.on("console", (m) => { if (/content security policy|refused to/i.test(m.text())) violations.push(m.text()); });
  page.on("pageerror", (e) => violations.push(String(e)));
  let ws = "";
  let paused = false;
  try {
    const a = await student.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
    expect(a.status(), await a.text()).toBe(201);
    ws = (await a.json()).id;
    const email = await signInAsAdmin(page, request);
    await expect(row(page, ws)).toBeVisible({ timeout: 20_000 });
    const extendBtn = row(page, ws).getByRole("button", { name: `Extend workspace ${ws}` });
    const destroyBtn = row(page, ws).getByRole("button", { name: `Destroy workspace ${ws}` });
    await expect(extendBtn).toBeVisible();
    await expect(destroyBtn).toBeVisible();
    const cellBox = await row(page, ws).locator("td.c-act").boundingBox();
    const extBox = await extendBtn.boundingBox();
    const dstBox = await destroyBtn.boundingBox();
    expect(cellBox).not.toBeNull();
    expect(extBox).not.toBeNull();
    expect(dstBox).not.toBeNull();
    expect(extBox!.width).toBeGreaterThan(40);
    expect(dstBox!.width).toBeGreaterThan(40);
    expect(extBox!.x).toBeGreaterThanOrEqual(cellBox!.x);
    expect(dstBox!.x + dstBox!.width).toBeLessThanOrEqual(cellBox!.x + cellBox!.width + 1);

    await test.step("extend: validation, quick buttons, the new expiry, the table refetches", async () => {
      const before = (await (await page.request.get(`${base}/api/dash/workspaces?q=${ws}`)).json()).workspaces[0].expiresInSec as number;
      await row(page, ws).getByRole("button", { name: `Extend workspace ${ws}` }).click();
      const dlg = page.getByRole("dialog");
      const minutes = dlg.getByTestId("admin-extend-minutes");
      await expect(minutes).toBeFocused();
      await expect(minutes).toHaveValue("30");
      await minutes.fill("0");
      await dlg.getByTestId("admin-extend-confirm").click();
      await expect(dlg.getByTestId("admin-extend-field-error")).toBeVisible();
      await minutes.fill("1.5");
      await dlg.getByTestId("admin-extend-confirm").click();
      await expect(dlg.getByTestId("admin-extend-field-error")).toContainText("whole number");
      await dlg.getByTestId("admin-extend-quick-60").click();
      await expect(minutes).toHaveValue("60");
      await dlg.getByTestId("admin-extend-confirm").click();
      await expect(dlg.getByTestId("admin-extend-done")).toContainText("New expiry");
      const after = (await (await page.request.get(`${base}/api/dash/workspaces?q=${ws}`)).json()).workspaces[0].expiresInSec as number;
      expect(after - before).toBeGreaterThan(59 * 60 - 30);
      expect(after - before).toBeLessThan(61 * 60 + 30);
      await page.keyboard.press("Escape");
      await expect(dlg).toBeHidden();
    });

    await test.step("an extend failure is shown without losing the table", async () => {
      await page.route(`**/api/dash/workspaces/${ws}/extend`, (r) => r.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ code: "audit_unavailable" }) }));
      await row(page, ws).getByRole("button", { name: /Extend/ }).click();
      await page.getByRole("dialog").getByTestId("admin-extend-confirm").click();
      await expect(page.getByRole("dialog").getByTestId("admin-extend-error")).toContainText("audit log could not be written");
      await page.unroute(`**/api/dash/workspaces/${ws}/extend`);
      await page.keyboard.press("Escape");
      await expect(row(page, ws)).toBeVisible();
    });

    await test.step("the detail drawer's actions slot extends too, and the drawer's Expires refreshes", async () => {
      await row(page, ws).locator("td").first().click();
      const drawer = page.getByTestId("admin-drawer");
      await expect(drawer).toBeVisible();
      const fields = page.getByTestId("admin-drawer-fields");
      const beforeText = await fields.innerText();
      await drawer.getByRole("button", { name: `Extend workspace ${ws}` }).click();
      const dlg = drawer.getByTestId("admin-extend-dialog");
      await expect(dlg).toBeVisible();
      await expect(dlg.getByTestId("admin-extend-minutes")).toBeFocused();
      await dlg.getByTestId("admin-extend-quick-120").click();
      await dlg.getByTestId("admin-extend-confirm").click();
      await expect(dlg.getByTestId("admin-extend-done")).toBeVisible();
      await expect.poll(async () => fields.innerText(), { timeout: 15_000 }).not.toBe(beforeText);
      await page.keyboard.press("Escape"); // closes the dialog
      await expect(dlg).toBeHidden();
      await page.keyboard.press("Escape"); // closes the drawer
      await expect(drawer).toBeHidden();
    });

    await test.step("pause asks for confirmation; while paused a NEW creation is refused and the running workspace is fine", async () => {
      const toggle = page.getByTestId("admin-pause-toggle");
      await expect(page.getByTestId("admin-creation-state")).toContainText("Open");
      await toggle.click();
      await page.getByTestId("admin-pause-cancel").click();
      await expect(page.getByTestId("admin-creation-state")).toContainText("Open");
      await toggle.click();
      await page.getByTestId("admin-pause-confirm").click();
      paused = true;
      await expect(page.getByTestId("admin-creation-state")).toContainText("Paused");
      await expect(toggle).toHaveText("Resume creation");
      await expect(page.getByTestId("badge-paused")).toBeVisible({ timeout: 15_000 }); // the host overview bar (#73) follows the toggle
      const refused = await newcomer.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
      expect(refused.status()).toBe(503);
      expect((await refused.json()).code).toBe("paused");
      expect((await student.get(`${base}/api/playgrounds/${ws}`)).status()).toBe(200);
      await expect(row(page, ws)).toBeVisible();
      expect((await (await page.request.get(`${base}/api/dash/creation`)).json()).paused).toBe(true);
    });

    await test.step("resume needs no confirmation; creation works again", async () => {
      await page.getByTestId("admin-pause-toggle").click();
      paused = false;
      await expect(page.getByTestId("admin-creation-state")).toContainText("Open");
      await expect(page.getByTestId("badge-paused")).toBeHidden({ timeout: 15_000 });
      const ok = await newcomer.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
      expect(ok.status(), await ok.text()).toBe(201);
      await newcomer.delete(`${base}/api/playgrounds/${(await ok.json()).id}`).catch(() => {});
    });

    await test.step("reconcile: preview first, then confirm; a leftover with no session is removed, the live workspace stays", async () => {
      const root = process.env.PLAYGROUND_ROOT;
      let orphan = "";
      if (root) { orphan = `00000000-e2e0-4000-8000-${String(run).padStart(12, "0")}`; mkdirSync(join(root, orphan), { recursive: true }); }
      await page.getByTestId("admin-reconcile-open").click();
      const dlg = page.getByRole("dialog");
      await expect(dlg.getByTestId("admin-reconcile-preview")).toBeVisible();
      if (orphan) {
        await expect(dlg.getByTestId("admin-reconcile-preview")).toContainText("cannot be undone");
        expect(existsSync(join(root!, orphan))).toBe(true); // the preview removed nothing
        await dlg.getByTestId("admin-reconcile-confirm").click();
        await expect(dlg.getByTestId("admin-reconcile-result")).toContainText("Removed");
        expect(existsSync(join(root!, orphan))).toBe(false);
      } else {
        await dlg.getByTestId("admin-reconcile-cancel").click();
      }
      await page.keyboard.press("Escape");
      await expect(row(page, ws)).toBeVisible();
    });

    await test.step("the audit panel shows each action with the admin's identity", async () => {
      await page.getByTestId("admin-audit-toggle").click();
      for (const action of ["extend", "pause-creation", "resume-creation"]) {
        await expect(page.getByTestId("admin-audit-row").filter({ hasText: action }).first()).toContainText(email);
      }
      if (process.env.PLAYGROUND_ROOT) {
        await expect(page.getByTestId("admin-audit-row").filter({ hasText: "reconcile" }).first()).toContainText(email);
      }
    });

    await test.step("a cross-site request and the bare token are refused", async () => {
      expect((await page.request.post(`${base}/api/dash/creation`, { headers: { origin: "https://evil.example" }, data: { paused: true } })).status()).toBe(403);
      expect((await student.post(`${base}/api/dash/reconcile`, { headers: admin, data: { dryRun: true } })).status()).toBe(401);
      expect((await (await page.request.get(`${base}/api/dash/creation`)).json()).paused).toBe(false);
    });
  } finally {
    if (paused) await request.post(`${base}/api/admin/creation`, { headers: admin, data: { paused: false } });
    if (ws) await student.delete(`${base}/api/playgrounds/${ws}`).catch(() => {});
    await student.dispose();
    await newcomer.dispose();
  }
  expect(violations, violations.join("\n")).toEqual([]);
});
