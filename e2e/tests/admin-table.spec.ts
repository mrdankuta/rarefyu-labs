import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

// The admin workspace table (#72). Same stack as admin-gate.spec.ts (Postgres, E2E_TEST_HOOKS=1, ADMIN_TOKEN, sign-up open):
// see docs/labs-platform/local-run.md ("Admin gate" and "Admin workspace table").
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;
let signIns = 0;
const admin = { authorization: `Bearer ${token}` };
const SEAT_KEY = "sk-e2e-table-secret-key-0001";

async function signInAsAdmin(page: Page, request: APIRequestContext) {
  const email = `e2e-table-admin-${run}-${++signIns}@example.test`;
  const up = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(up.status(), await up.text()).toBe(200);
  const f = await request.post(`${base}/api/_test/user-flags`, { headers: admin, data: { email, role: "admin" } });
  expect(f.status()).toBe(200);
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await page.waitForURL(`${base}/admin`);
  return email;
}

const row = (page: Page, id: string) => page.locator(`[data-testid="admin-ws-row"][data-id="${id}"]`);

test("an admin sees a new workspace, finds it by filters and search, and watches it move to ended when destroyed", async ({ page, request, playwright }) => {
  const label = `Table Tester ${run}`;
  const seatRes = await request.post(`${base}/api/admin/seats`, { headers: admin, data: { seats: [{ label, key: SEAT_KEY }] } });
  expect(seatRes.status()).toBe(201);
  const seat = (await seatRes.json()).seats[0] as { id: string; code: string };
  const student = await playwright.request.newContext(); // its own cookie jar: the student, not the admin
  const other = await playwright.request.newContext();
  let seatWs = "";
  let anonWs = "";
  try {
    const email = await signInAsAdmin(page, request);
    await expect(page.getByTestId("admin-identity")).toHaveText(email);
    await expect(page.getByTestId("admin-ws-table")).toBeVisible();

    await test.step("a workspace created through the normal API appears without a reload", async () => {
      const a = await student.post(`${base}/api/playgrounds`, { data: { track: "demo-agent", seatCode: seat.code } });
      expect(a.status(), await a.text()).toBe(201);
      seatWs = (await a.json()).id;
      const b = await other.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
      expect(b.status(), await b.text()).toBe(201);
      anonWs = (await b.json()).id;
      await expect(row(page, seatWs)).toBeVisible({ timeout: 20_000 }); // the table polls itself
      await expect(row(page, anonWs)).toBeVisible();
      await expect(row(page, seatWs)).toHaveAttribute("data-status", "active");
      await expect(row(page, seatWs)).toContainText(label);
      await expect(row(page, seatWs)).toContainText("demo-agent");
      await expect(row(page, anonWs)).toContainText("anon·");
    });

    await test.step("no seat code, key or full owner identity is on the page", async () => {
      const html = await page.content();
      expect(html).not.toContain(seat.code);
      expect(html).not.toContain(SEAT_KEY);
      expect(html).not.toMatch(/127\.0\.0\.1::|::1::/);
    });

    await test.step("search finds it by seat label and by id; the other row drops out", async () => {
      await page.getByTestId("admin-ws-search").fill(label);
      await expect(row(page, seatWs)).toBeVisible();
      await expect(row(page, anonWs)).toHaveCount(0);
      await page.getByTestId("admin-ws-search").fill(anonWs.slice(0, 8));
      await expect(row(page, anonWs)).toBeVisible();
      await expect(row(page, seatWs)).toHaveCount(0);
      await page.getByTestId("admin-ws-search").fill("no-such-workspace-xyz");
      await expect(page.getByTestId("admin-ws-empty")).toContainText("No workspaces match");
      await page.getByTestId("admin-ws-search").fill("");
      await expect(row(page, seatWs)).toBeVisible();
    });

    await test.step("status, lesson and seat filters", async () => {
      await page.getByTestId("admin-ws-seat").selectOption({ label });
      await expect(row(page, seatWs)).toBeVisible();
      await expect(row(page, anonWs)).toHaveCount(0);
      await page.getByTestId("admin-ws-seat").selectOption("");
      await page.getByTestId("admin-ws-lesson").selectOption("demo-agent");
      await expect(row(page, anonWs)).toBeVisible();
      await page.getByTestId("admin-ws-status").selectOption("sleeping");
      await expect(row(page, seatWs)).toHaveCount(0);
      await page.getByTestId("admin-ws-status").selectOption("active");
      await expect(row(page, seatWs)).toBeVisible();
      await page.getByTestId("admin-ws-lesson").selectOption("");
      await page.getByTestId("admin-ws-status").selectOption("");
    });

    await test.step("column headers are buttons that sort and set aria-sort", async () => {
      const age = page.getByRole("columnheader", { name: /Age/ });
      await page.getByTestId("admin-ws-sort-age").click();
      await expect(age).toHaveAttribute("aria-sort", "descending");
      await page.getByTestId("admin-ws-sort-age").click();
      await expect(age).toHaveAttribute("aria-sort", "ascending");
      await page.getByTestId("admin-ws-sort-age").focus();
      await expect(page.getByTestId("admin-ws-sort-age")).toBeFocused();
    });

    await test.step("destroyed through the existing API: it leaves the active list and shows under include ended", async () => {
      const del = await student.delete(`${base}/api/playgrounds/${seatWs}`);
      expect(del.status(), await del.text()).toBe(200);
      await expect(row(page, seatWs)).toHaveCount(0, { timeout: 20_000 });
      await expect(row(page, anonWs)).toBeVisible();
      await page.getByTestId("admin-ws-ended").check();
      await expect(row(page, seatWs)).toBeVisible();
      await expect(row(page, seatWs)).toHaveAttribute("data-status", "destroyed");
      await page.getByTestId("admin-ws-ended").uncheck();
      await expect(row(page, seatWs)).toHaveCount(0);
    });
  } finally {
    if (anonWs) await other.delete(`${base}/api/playgrounds/${anonWs}`).catch(() => {});
    if (seatWs) await student.delete(`${base}/api/playgrounds/${seatWs}`).catch(() => {});
    await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin }).catch(() => {});
    await student.dispose();
    await other.dispose();
  }
});

test("a signed-in user's workspace shows their email as the owner (looked up from the auth database)", async ({ page, request, playwright }) => {
  const memberEmail = `e2e-table-member-${run}@example.test`;
  const member = await playwright.request.newContext();
  let ws = "";
  try {
    const up = await member.post(`${base}/api/auth/sign-up/email`, { data: { email: memberEmail, password: PASSWORD, name: "Member" } });
    expect(up.status(), await up.text()).toBe(200); // sign-up leaves the member signed in on this context
    const made = await member.post(`${base}/api/playgrounds`, { data: { track: "demo-agent" } });
    expect(made.status(), await made.text()).toBe(201);
    ws = (await made.json()).id;
    await signInAsAdmin(page, request);
    await expect(row(page, ws)).toBeVisible({ timeout: 20_000 });
    await expect(row(page, ws)).toContainText(memberEmail);
    await page.getByTestId("admin-ws-search").fill(memberEmail.toUpperCase().slice(0, 20));
    await expect(row(page, ws)).toBeVisible();
  } finally {
    if (ws) await member.delete(`${base}/api/playgrounds/${ws}`).catch(() => {});
    await member.dispose();
  }
});

test("the table needs an admin session: the API answers 401 to an anonymous caller, and the token is refused", async ({ request }) => {
  expect((await request.get(`${base}/api/dash/workspaces`)).status()).toBe(401);
  expect((await request.get(`${base}/api/dash/workspaces`, { headers: admin })).status()).toBe(401);
});

test("hostile strings from students and spreadsheets render as text; the admin page carries a strict CSP and nothing runs", async ({ page, request, playwright }) => {
  const hostile = `<img src=x onerror="window.__xss=1"><svg onload="window.__xss=2">`;
  const seatRes = await request.post(`${base}/api/admin/seats`, { headers: admin, data: { seats: [{ label: hostile, key: SEAT_KEY + "-xss" }] } });
  expect(seatRes.status()).toBe(201);
  const seat = (await seatRes.json()).seats[0] as { id: string; code: string };
  const student = await playwright.request.newContext();
  let ws = "";
  const dialogs: string[] = [];
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
  try {
    // A lab id is whatever the client sends; it is shown in the table too.
    const made = await student.post(`${base}/api/playgrounds`, { data: { track: "demo-agent", seatCode: seat.code, labId: hostile } });
    expect(made.status(), await made.text()).toBe(201);
    ws = (await made.json()).id;
    const csp: string[] = [];
    page.on("response", (r) => { if (new URL(r.url()).pathname === "/admin" && r.request().resourceType() === "document") csp.push(r.headers()["content-security-policy"] ?? ""); });
    await signInAsAdmin(page, request);
    await expect(row(page, ws)).toBeVisible({ timeout: 20_000 });
    await expect(row(page, ws)).toContainText("<img src=x onerror="); // shown literally
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.locator("table img, table svg, table script").count()).toBe(0);
    expect(dialogs).toEqual([]);
    const policy = csp.at(-1) ?? "";
    expect(policy).toContain("default-src 'self'");
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("object-src 'none'");
    expect(policy).not.toMatch(/script-src[^;]*unsafe-inline/);
    // The CSP did not break the app: it hydrated (sorting is client-side).
    await page.getByTestId("admin-ws-sort-age").click();
    await expect(page.getByRole("columnheader", { name: /Age/ })).toHaveAttribute("aria-sort", "descending");
  } finally {
    if (ws) await student.delete(`${base}/api/playgrounds/${ws}`).catch(() => {});
    await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin }).catch(() => {});
    await student.dispose();
  }
});
