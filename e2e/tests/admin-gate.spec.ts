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

  // Sign-out is a client-side onclick: a click before the page hydrates (vite dev resolves goto() earlier) does nothing.
  await page.waitForLoadState("networkidle");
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

// Sign-in must be safe BEFORE the client hydrates (the form's default method is GET): a password must never reach a URL.
test.describe("sign-in without JavaScript / before hydration never puts the password in a URL", () => {
  const SECRET = PASSWORD;
  const watch = (page: Page) => {
    const urls: string[] = [];
    page.on("request", (r) => urls.push(r.url()));
    page.on("response", (r) => urls.push(r.url(), r.headers()["location"] ?? ""));
    return urls;
  };
  const noSecret = (urls: string[]) => {
    for (const u of urls) {
      expect(u).not.toContain(SECRET);
      expect(u).not.toContain(encodeURIComponent(SECRET));
      expect(u.toLowerCase()).not.toMatch(/[?&]password=/);
    }
  };

  test("JavaScript disabled: the form is a POST, signs in, lands on /admin, no password in any URL", async ({ browser, request }) => {
    const email = `e2e-nojs-${run}@example.test`;
    await signUp(request, email);
    await flags(request, email, { role: "admin" });
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    const page = await ctx.newPage();
    const urls = watch(page);
    await page.goto(`${base}/sign-in?next=%2Fadmin`);
    expect(await page.locator("form").getAttribute("method")).toMatch(/post/i);
    await page.getByTestId("signin-email").fill(email);
    await page.getByTestId("signin-password").fill(PASSWORD);
    await page.getByTestId("signin-submit").click();
    await page.waitForURL(`${base}/admin`);
    await expect(page.getByTestId("admin-heading")).toHaveText("Admin");
    noSecret(urls);
    expect(page.url()).not.toContain("password");
    await ctx.close();
  });

  test("JavaScript disabled: wrong password re-renders a generic message, keeps the email, never echoes the password", async ({ browser }) => {
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    const page = await ctx.newPage();
    const urls = watch(page);
    await page.goto(`${base}/sign-in`);
    await page.getByTestId("signin-email").fill(`nobody-${run}@example.test`);
    await page.getByTestId("signin-password").fill("wrong-password-0123");
    await page.getByTestId("signin-submit").click();
    await expect(page.getByTestId("signin-error")).toHaveText("Wrong email or password.");
    expect(await page.content()).not.toContain("wrong-password-0123");
    expect(page.url()).toBe(`${base}/sign-in`);
    noSecret(urls);
    await ctx.close();
  });

  test("JavaScript disabled: a failed attempt keeps the (vetted) next, so the retry still lands where it should", async ({ browser }) => {
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto(`${base}/sign-in?next=%2Fadmin%2Fx`);
    await page.getByTestId("signin-email").fill(`nobody-${run}@example.test`);
    await page.getByTestId("signin-password").fill("wrong-password-0123");
    await page.getByTestId("signin-submit").click();
    await expect(page.getByTestId("signin-error")).toBeVisible();
    expect(await page.locator('input[name="next"]').inputValue()).toBe("/admin/x");
    await ctx.close();
  });

  test("the form's own page sets Referrer-Policy same-origin (Caddy's no-referrer makes a native POST send Origin: null) and the strict CSP", async ({ request }) => {
    const res = await request.get(`${base}/sign-in`);
    const html = await res.text();
    expect(html).toMatch(/<meta name="referrer" content="same-origin"/);
    const csp = res.headers()["content-security-policy"] ?? "";
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  test("a cross-site POST to the sign-in action is refused before it reaches the API (login CSRF), whatever the content type", async ({ request }) => {
    const email = `e2e-csrf-${run}@example.test`; // never registered: the point is that the action is not even reached
    const host = new URL(base!).host;
    const attempts: Array<[string, Record<string, string>]> = [
      ["evil Origin", { origin: "https://evil.example" }],
      ["Origin: null", { origin: "null" }],
      ["sibling subdomain", { origin: `http://evil.${host}` }],
      ["cross-site fetch metadata, no Origin", { "sec-fetch-site": "cross-site" }],
    ];
    for (const [label, headers] of attempts) {
      for (const ct of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
        const r = await request.post(`${base}/sign-in`, { headers: { ...headers, "content-type": ct, accept: "text/html" }, data: `email=${encodeURIComponent(email)}&password=${PASSWORD}`, maxRedirects: 0 });
        expect(r.status(), `${label} / ${ct}`).toBe(403);
        expect(r.headers()["set-cookie"] ?? "", `${label} / ${ct}`).not.toContain("session_token");
      }
    }
  });

  test("submitting BEFORE hydration (script blocked until after the click) is a POST, signs in", async ({ page, request }) => {
    const email = `e2e-prehydrate-${run}@example.test`;
    await signUp(request, email);
    await flags(request, email, { role: "admin" });
    const urls = watch(page);
    // Hold every script back so the submit happens on the un-hydrated page.
    await page.route(/\.(js|mjs)(\?.*)?$/, (route) => route.abort());
    await page.goto(`${base}/sign-in?next=%2Fadmin`);
    await page.getByTestId("signin-email").fill(email);
    await page.getByTestId("signin-password").fill(PASSWORD);
    await Promise.all([
      page.waitForURL(`${base}/admin`),
      page.getByTestId("signin-submit").click(),
    ]);
    await page.unroute(/\.(js|mjs)(\?.*)?$/);
    await expect(page.getByTestId("admin-heading")).toHaveText("Admin");
    noSecret(urls);
  });

  test("hydrated flow still works and sends no credentials in any URL", async ({ page, request }) => {
    const email = `e2e-hydrated-${run}@example.test`;
    await signUp(request, email);
    await flags(request, email, { role: "admin" });
    const urls = watch(page);
    await signInViaForm(page, email);
    await page.waitForURL(`${base}/admin`);
    noSecret(urls);
  });

  test("a hostile next is ignored (falls back to /admin)", async ({ browser, request }) => {
    const email = `e2e-next-${run}@example.test`;
    await signUp(request, email);
    await flags(request, email, { role: "admin" });
    const ctx = await browser.newContext({ javaScriptEnabled: false });
    const page = await ctx.newPage();
    await page.goto(`${base}/sign-in?next=${encodeURIComponent("//evil.example/x")}`);
    await page.getByTestId("signin-email").fill(email);
    await page.getByTestId("signin-password").fill(PASSWORD);
    await page.getByTestId("signin-submit").click();
    await page.waitForURL(`${base}/admin`);
    await ctx.close();
  });

  test("GET /sign-in with credentials in the query signs nobody in, is bounced to the clean URL and never echoed", async ({ page, request }) => {
    const email = `e2e-get-${run}@example.test`;
    await signUp(request, email);
    const res = await request.get(`${base}/sign-in?email=${encodeURIComponent(email)}&password=${PASSWORD}&next=%2Fadmin`, { maxRedirects: 0 });
    expect(res.status()).toBe(303);
    const loc = res.headers()["location"] ?? "";
    expect(loc).toBe("/sign-in?next=%2Fadmin");
    expect(res.headers()["set-cookie"] ?? "").toBe("");
    expect(await res.text()).not.toContain(PASSWORD);
    await page.goto(`${base}/sign-in?email=${encodeURIComponent(email)}&password=${PASSWORD}&next=%2Fadmin`);
    await expect(page).toHaveURL(/\/sign-in\?next=%2Fadmin$/);
    expect(await page.content()).not.toContain(PASSWORD);
    const me = await page.request.get(`${base}/api/dash/me`);
    expect(me.status()).toBe(401); // not signed in
    // the API itself also refuses it
    const api = await request.get(`${base}/api/auth/sign-in/email?email=${encodeURIComponent(email)}&password=${PASSWORD}`);
    expect(api.status()).toBe(400);
  });

  test("a cross-origin form POST to /sign-in is refused (403)", async ({ request }) => {
    const r = await request.post(`${base}/sign-in`, { headers: { origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" }, data: "email=a@b.c&password=x" });
    expect(r.status()).toBe(403);
  });
});
