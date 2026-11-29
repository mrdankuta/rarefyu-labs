import { expect, test, type APIRequestContext } from "@playwright/test";

// Admin host overview bar (#73). Same stack as admin-gate.spec.ts (real Postgres, E2E_TEST_HOOKS=1, DRIVER=local):
// see docs/labs-platform/local-run.md ("Admin gate"). Not in SEATS_REQUIRED mode (it creates an anonymous workspace).
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;

async function makeAdmin(request: APIRequestContext, email: string) {
  const s = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(s.status(), await s.text()).toBe(200);
  const f = await request.post(`${base}/api/_test/user-flags`, { headers: { authorization: `Bearer ${token}` }, data: { email, role: "admin" } });
  expect(f.status(), await f.text()).toBe(200);
}

const runningOf = (text: string) => Number(/^(\d+) of (\d+)/.exec(text.trim())?.[1] ?? NaN);

test("an admin sees the host bar with plausible numbers, and it updates after a workspace is created", async ({ page, request }) => {
  const email = `e2e-overview-${run}@example.test`;
  await makeAdmin(request, email);
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page).toHaveURL(`${base}/admin`);

  // Accessible landmark; ready once the first poll lands.
  const bar = page.getByRole("region", { name: "Host overview" });
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAttribute("data-state", "ready");
  const ws = page.getByTestId("tile-workspaces");
  const before = runningOf(await ws.locator(".val").innerText());
  expect(before).toBeGreaterThanOrEqual(0);
  await expect(page.getByTestId("tile-load")).toContainText(/\d+\.\d\d \/ \d+\.\d\d \/ \d+\.\d\d/);
  await expect(page.getByTestId("tile-load")).toContainText(/\d+ CPUs?/);
  await expect(page.getByTestId("tile-memory")).toContainText(/(MB|GB)/);
  await expect(page.getByTestId("tile-seats")).toContainText(/in use of \d+|unavailable/);
  await expect(page.getByTestId("tile-provisioning")).toContainText("since API start");
  await expect(page.getByTestId("overview-updated")).toContainText(/^Updated \d/);

  // Nothing identifying in the page: no workspace ids or session keys leak into the bar.
  const owner = `e2e-owner-canary-${run}`;
  const created = await request.post(`${base}/api/playgrounds`, { headers: { "content-type": "application/json", "x-session-key": owner }, data: {} });
  expect(created.status(), await created.text()).toBe(201);
  const { id } = await created.json();

  await expect(ws.locator(".val")).toContainText(new RegExp(`^${before + 1} of`), { timeout: 20_000 }); // next 5 s poll
  const html = await bar.innerHTML();
  expect(html).not.toContain(id);
  expect(html).not.toContain(owner);
  expect(html).not.toContain(email);

  await request.delete(`${base}/api/playgrounds/${id}`, { headers: { "x-session-key": owner } }).catch(() => {});
});

test("the bar fits a narrow screen without horizontal scroll and keeps its height across refreshes", async ({ page, request }) => {
  const email = `e2e-overview-narrow-${run}@example.test`;
  await makeAdmin(request, email);
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  const bar = page.getByTestId("host-overview");
  await expect(bar).toHaveAttribute("data-state", "ready");
  const h1 = (await bar.boundingBox())!.height;
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.waitForTimeout(6_000); // at least one refresh
  const h2 = (await bar.boundingBox())!.height;
  expect(Math.abs(h2 - h1)).toBeLessThanOrEqual(1);
});

test("the overview API: session only, no-store; the legacy token is refused", async ({ request }) => {
  const t = await request.get(`${base}/api/dash/overview`, { headers: { authorization: `Bearer ${token}` } });
  expect(t.status()).toBe(401);
  expect(t.headers()["cache-control"]).toContain("no-store");
  expect((await request.get(`${base}/api/dash/overview`)).status()).toBe(401);
});
