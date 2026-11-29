import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// Admin sign-in and the gated /admin page (#71). Needs a stack with a real Postgres (auth migrated), E2E_TEST_HOOKS=1,
// ADMIN_TOKEN, and ADMIN_EMAILS=<E2E_ALLOWLISTED_EMAIL>: see docs/labs-platform/local-run.md ("Admin gate").
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
const allowlisted = process.env.E2E_ALLOWLISTED_EMAIL ?? "e2e-allow@example.test";
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;

async function signUp(request: APIRequestContext, email: string) {
  const r = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(r.status(), await r.text()).toBe(200);
}
async function flags(request: APIRequestContext, email: string, f: { emailVerified?: boolean; role?: "admin" | "user" }) {
  const r = await request.post(`${base}/api/_test/user-flags`, { headers: { authorization: `Bearer ${token}` }, data: { email, ...f } });
  expect(r.status(), await r.text()).toBe(200);
}
async function signInViaForm(page: Page, email: string, next = "/admin") {
  await page.goto(`${base}/sign-in?next=${encodeURIComponent(next)}`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
}

test("anonymous visitor is redirected to sign-in, and returned to /admin afterwards", async ({ page, request }) => {
  const email = `e2e-admin-role-${run}@example.test`;
  await signUp(request, email);
  await flags(request, email, { role: "admin" });

  const res = await page.goto(`${base}/admin`);
  expect(res?.status()).toBe(200); // the sign-in page, after the redirect
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fadmin$/);
  await expect(page.getByTestId("signin-title")).toBeVisible();
  await expect(page.getByTestId("admin-heading")).toHaveCount(0);
  expect(await page.content()).not.toContain("admin-identity");

  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await expect(page).toHaveURL(`${base}/admin`);
  await expect(page.getByTestId("admin-heading")).toHaveText("Admin");
  await expect(page.getByTestId("admin-identity")).toHaveText(email);
  await expect(page.getByTestId("admin-workspaces")).toBeVisible(); // the placeholder #72 plugs into
});

test("a signed-in non-admin gets the forbidden page (403) and no admin content", async ({ page, request }) => {
  const email = `e2e-member-${run}@example.test`;
  await signUp(request, email);
  await flags(request, email, { emailVerified: true }); // verified, but neither role nor allowlisted
  await signInViaForm(page, email, "/");
  await page.waitForURL(`${base}/`);
  const res = await page.goto(`${base}/admin`);
  expect(res?.status()).toBe(403);
  expect(res?.headers()["cache-control"]).toContain("no-store");
  await expect(page.getByTestId("admin-error-title")).toHaveText("Not allowed");
  await expect(page.getByTestId("admin-heading")).toHaveCount(0);
  const html = await page.content();
  expect(html).not.toContain("admin-identity");
  expect(html).not.toContain(email);
});

test("allowlisted email works only once the account is verified, with no role assigned", async ({ page, request }) => {
  // The allowlisted address may already exist from an earlier run on this database: ignore a duplicate sign-up.
  await request.post(`${base}/api/auth/sign-up/email`, { data: { email: allowlisted, password: PASSWORD, name: "E2E" } });
  await flags(request, allowlisted, { role: "user", emailVerified: false });
  await signInViaForm(page, allowlisted);
  await page.waitForURL(`${base}/admin`);
  await expect(page.getByTestId("admin-error-title")).toHaveText("Not allowed"); // unverified: refused

  await flags(request, allowlisted, { emailVerified: true });
  await page.goto(`${base}/admin`);
  await expect(page.getByTestId("admin-identity")).toHaveText(allowlisted);

  await page.getByTestId("admin-signout").click();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.goto(`${base}/admin`);
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fadmin$/);
});

test("the legacy token is not a way into the dashboard", async ({ request }) => {
  const r = await request.get(`${base}/api/dash/me`, { headers: { authorization: `Bearer ${token}` } });
  expect(r.status()).toBe(401);
  expect(r.headers()["cache-control"]).toContain("no-store");
});

test("a member cannot make themselves an instructor by creating a cohort", async ({ request }) => {
  const email = `e2e-member-org-${run}@example.test`;
  await signUp(request, email);
  // sign-up already signed this context in (cookie jar); state-changing calls carry the page origin like a browser does
  const org = await request.post(`${base}/api/auth/organization/create`, { headers: { origin: base! }, data: { name: "mine", slug: `mine-${run}` } });
  expect(org.status()).toBeGreaterThanOrEqual(400);
  expect((await request.post(`${base}/api/teach/announce`, { headers: { origin: base! }, data: { message: "hello class" } })).status()).toBe(403);
  expect((await request.get(`${base}/api/dash/me`)).status()).toBe(403);
});
