import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Admin workspace detail drawer (#75). Same stack as admin-table.spec.ts (docs/labs-platform/local-run.md): Postgres,
// E2E_TEST_HOOKS=1, ENABLE_SIGNUP=1, ADMIN_TOKEN, DRIVER=local. The local driver has no container stats, so the correct
// thing to see here is the "unavailable" state with everything else present. Sign-ups are rate limited (3/min): wait between runs.
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;
const admin = { authorization: `Bearer ${token}` };
const SEAT_KEY = "sk-e2e-detail-secret-key-0001";

async function signInAsAdmin(page: Page, request: APIRequestContext) {
  const email = `e2e-detail-admin-${run}@example.test`;
  const up = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(up.status(), await up.text()).toBe(200);
  expect((await request.post(`${base}/api/_test/user-flags`, { headers: admin, data: { email, role: "admin" } })).status()).toBe(200);
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await page.waitForURL(`${base}/admin`);
}
const row = (page: Page, id: string) => page.locator(`[data-testid="admin-ws-row"][data-id="${id}"]`);

test("an admin opens a workspace's detail drawer from the keyboard, sees every section (stats unavailable on the local driver), closes with ESC and focus returns", async ({ page, request, playwright }) => {
  const seatRes = await request.post(`${base}/api/admin/seats`, { headers: admin, data: { seats: [{ label: `Detail Tester ${run}`, key: SEAT_KEY }] } });
  expect(seatRes.status()).toBe(201);
  const seat = (await seatRes.json()).seats[0] as { id: string; code: string };
  const student = await playwright.request.newContext();
  const violations: string[] = [];
  page.on("console", (m) => { if (/content security policy|refused to/i.test(m.text())) violations.push(m.text()); });
  page.on("pageerror", (e) => violations.push(String(e)));
  const detailCalls: string[] = [];
  page.on("request", (r) => { if (/\/api\/dash\/workspaces\/[^/]+$/.test(new URL(r.url()).pathname)) detailCalls.push(r.url()); });
  const a = await student.post(`${base}/api/playgrounds`, { data: { track: "demo-agent", seatCode: seat.code } });
  expect(a.status(), await a.text()).toBe(201);
  const ws = (await a.json()).id as string;
  try {
    await signInAsAdmin(page, request);
    await expect(row(page, ws)).toBeVisible({ timeout: 20_000 });
    expect(detailCalls.length, "the table poll never asks for stats").toBe(0);

    await test.step("Enter on the focused row opens the drawer and moves focus into it", async () => {
      await row(page, ws).focus();
      await page.keyboard.press("Enter");
      const drawer = page.getByTestId("admin-drawer");
      await expect(drawer).toBeVisible();
      await expect(drawer).toHaveAttribute("role", "dialog");
      await expect(drawer).toHaveAttribute("aria-labelledby", "wd-title");
      await expect(page.getByTestId("admin-drawer-title")).toBeFocused();
      await expect(page.getByTestId("admin-drawer-title")).toContainText(ws.slice(0, 8));
    });

    await test.step("fields, unavailable stats, heartbeat, empty checks and audit all render", async () => {
      await expect(page.getByTestId("admin-drawer-fields")).toContainText(`Detail Tester ${run}`);
      await expect(page.getByTestId("admin-drawer-fields")).toContainText("demo-agent");
      await expect(page.getByTestId("admin-drawer-fields")).toContainText(ws);
      await expect(page.getByTestId("admin-drawer-stats-unavailable")).toContainText("Stats unavailable");
      await expect(page.getByTestId("admin-drawer-seen")).toContainText("Last heartbeat");
      await expect(page.getByTestId("admin-drawer-no-checks")).toBeVisible();
      await expect(page.getByTestId("admin-drawer-no-subs")).toBeVisible();
      await expect(page.getByTestId("admin-drawer-no-audit")).toBeVisible();
      await expect(page.getByTestId("admin-drawer-actions").getByRole("button", { name: `Destroy workspace ${ws}` })).toBeVisible();
      const html = await page.content();
      for (const s of [seat.code, SEAT_KEY]) expect(html).not.toContain(s);
    });

    await test.step("the table stays live behind it (not a modal) and the drawer refreshes on its own rhythm", async () => {
      const before = detailCalls.length;
      expect(before).toBeGreaterThanOrEqual(1);
      await expect(page.getByTestId("admin-ws-search")).toBeEnabled();
      await page.getByTestId("admin-ws-search").fill("zzz-no-match");
      await expect(page.getByTestId("admin-ws-empty")).toBeVisible();
      await expect(page.getByTestId("admin-drawer")).toBeVisible(); // the drawer outlives a filter that hides its row
      await page.getByTestId("admin-ws-search").fill("");
      await expect.poll(() => detailCalls.length, { timeout: 15_000 }).toBeGreaterThan(before);
    });

    await test.step("ESC closes it, focus goes back to the row, and the requests stop", async () => {
      await page.getByTestId("admin-drawer-title").focus();
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("admin-drawer")).toHaveCount(0);
      await expect(row(page, ws)).toBeFocused();
      const n = detailCalls.length;
      await page.waitForTimeout(6500);
      expect(detailCalls.length, "no polling after close").toBe(n);
    });

    await test.step("a click opens it too; the Destroy button does not (it opens its own confirm), and ESC in the confirm leaves the drawer open", async () => {
      await row(page, ws).getByRole("button", { name: `Destroy workspace ${ws}` }).click();
      await expect(page.getByTestId("admin-destroy-dialog")).toBeVisible();
      await expect(page.getByTestId("admin-drawer")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await row(page, ws).locator("td.c-id").click();
      await expect(page.getByTestId("admin-drawer")).toBeVisible();
      await page.getByTestId("admin-drawer-actions").getByRole("button", { name: `Destroy workspace ${ws}` }).click();
      const drawerDlg = page.getByTestId("admin-drawer-actions").getByTestId("admin-destroy-dialog");
      await expect(drawerDlg).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(drawerDlg).not.toBeVisible();
      await expect(page.getByTestId("admin-drawer")).toBeVisible();
      await page.getByTestId("admin-drawer-close").click();
      await expect(page.getByTestId("admin-drawer")).toHaveCount(0);
    });

    expect(violations, violations.join("\n")).toEqual([]);
  } finally {
    await student.delete(`${base}/api/playgrounds/${ws}`).catch(() => {});
    await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin }).catch(() => {});
    await student.dispose();
  }
});
