import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Admin destroy + audit log (#76). Same stack as admin-table.spec.ts (docs/labs-platform/local-run.md), with
// AUDIT_FILE/DATA_DIR pointed at a throwaway folder. Sign-ups are rate limited (3/min): wait between runs.
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;
let signIns = 0;
const admin = { authorization: `Bearer ${token}` };

async function signInAsAdmin(page: Page, request: APIRequestContext) {
  const email = `e2e-destroy-admin-${run}-${++signIns}@example.test`;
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

test("an admin destroys a workspace through the confirm dialog; it leaves the active list and the audit panel shows who did it", async ({ page, request, playwright }) => {
  const student = await playwright.request.newContext();
  const bystander = await playwright.request.newContext();
  const violations: string[] = [];
  page.on("console", (m) => { if (/content security policy|refused to/i.test(m.text())) violations.push(m.text()); });
  page.on("pageerror", (e) => violations.push(String(e)));
  let ws = "";
  let keep = "";
  try {
    const a = await student.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
    expect(a.status(), await a.text()).toBe(201);
    ws = (await a.json()).id;
    const b = await bystander.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
    expect(b.status(), await b.text()).toBe(201);
    keep = (await b.json()).id;

    const email = await signInAsAdmin(page, request);
    await expect(row(page, ws)).toBeVisible({ timeout: 20_000 });
    await expect(row(page, keep)).toBeVisible();

    const btn = row(page, ws).getByRole("button", { name: `Destroy workspace ${ws}` });
    await test.step("the dialog names the workspace and says it cannot be undone; ESC cancels and focus returns", async () => {
      await btn.focus();
      await page.keyboard.press("Enter");
      const dlg = page.getByRole("dialog");
      await expect(dlg).toBeVisible();
      await expect(dlg).toContainText(ws);
      await expect(dlg).toContainText("anon·");
      await expect(dlg).toContainText("cannot be undone");
      await expect(page.getByRole("dialog").getByTestId("admin-destroy-cancel")).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dlg).toBeHidden();
      await expect(btn).toBeFocused();
      await expect(row(page, ws)).toBeVisible();
      await btn.click();
      await page.getByRole("dialog").getByTestId("admin-destroy-cancel").click();
      await expect(page.getByRole("dialog")).toBeHidden();
    });

    await test.step("confirm: the row leaves the active list, the other one stays", async () => {
      await btn.click();
      await page.getByRole("dialog").getByTestId("admin-destroy-confirm").click();
      await expect(row(page, ws)).toHaveCount(0, { timeout: 15_000 });
      await expect(row(page, keep)).toBeVisible();
      await expect(page.getByRole("dialog")).toBeHidden();
    });

    await test.step("it shows under Include ended, with no destroy button", async () => {
      await page.getByTestId("admin-ws-ended").check();
      await expect(row(page, ws)).toHaveAttribute("data-status", "destroyed");
      await expect(row(page, ws).getByRole("button", { name: /Destroy/ })).toHaveCount(0);
      await page.getByTestId("admin-ws-ended").uncheck();
    });

    await test.step("the audit panel lists the action with the admin's identity", async () => {
      await page.getByTestId("admin-audit-toggle").click();
      const entry = page.locator(`[data-testid="admin-audit-row"][data-workspace="${ws}"]`);
      await expect(entry).toHaveCount(1);
      await expect(entry).toContainText(email);
      await expect(entry).toContainText("destroy");
      await expect(entry).toContainText("destroyed");
      await expect(entry.locator("time")).toHaveAttribute("datetime", /^\d{4}-/);
    });

    await test.step("destroying it again (another tab, a script) is harmless", async () => {
      const again = await page.request.post(`${base}/api/dash/workspaces/${ws}/destroy`);
      expect(again.status()).toBe(200);
      expect(await again.json()).toMatchObject({ ok: true, already: true });
      const page2 = await (await page.context().newPage());
      await page2.goto(`${base}/admin`);
      await expect(page2.getByTestId("admin-ws-count")).toContainText("workspace"); // hydrated and loaded
      await page2.getByTestId("admin-audit-toggle").click();
      await expect(page2.locator(`[data-testid="admin-audit-row"][data-workspace="${ws}"]`)).toHaveCount(2);
      await page2.close();
    });

    await test.step("a cross-site request is refused and the audit endpoint hides from the token", async () => {
      const evil = await page.request.post(`${base}/api/dash/workspaces/${keep}/destroy`, { headers: { origin: "https://evil.example" } });
      expect(evil.status()).toBe(403);
      await expect(row(page, keep)).toBeVisible();
      expect((await bystander.get(`${base}/api/dash/audit`, { headers: admin })).status()).toBe(401); // a cookie-less script with the token
      expect((await bystander.post(`${base}/api/dash/workspaces/${keep}/destroy`, { headers: admin })).status()).toBe(401);
    });

    await test.step("a failure keeps the table and says why", async () => {
      await page.route(`**/api/dash/workspaces/${keep}/destroy`, (r) => r.fulfill({ status: 429, headers: { "retry-after": "7" }, body: "{}" }));
      await row(page, keep).getByRole("button", { name: /Destroy/ }).click();
      await page.getByRole("dialog").getByTestId("admin-destroy-confirm").click();
      await expect(page.getByRole("dialog").getByTestId("admin-destroy-error")).toContainText("7 seconds");
      await expect(page.getByRole("dialog")).toBeVisible();
      await page.unroute(`**/api/dash/workspaces/${keep}/destroy`);
      await page.route(`**/api/dash/workspaces/${keep}/destroy`, (r) => r.fulfill({ status: 503, body: "{}" }));
      await page.getByRole("dialog").getByTestId("admin-destroy-confirm").click();
      await expect(page.getByRole("dialog").getByTestId("admin-destroy-error")).toContainText("503");
      await page.keyboard.press("Escape");
      await expect(row(page, keep)).toBeVisible();
      await page.unroute(`**/api/dash/workspaces/${keep}/destroy`);
    });

    expect(violations, violations.join("\n")).toEqual([]);
  } finally {
    if (ws) await student.delete(`${base}/api/playgrounds/${ws}`).catch(() => {});
    if (keep) await bystander.delete(`${base}/api/playgrounds/${keep}`).catch(() => {});
    await student.dispose();
    await bystander.dispose();
  }
});
