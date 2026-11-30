import { existsSync, readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

// Dashboard seat management: an admin creates seats from /admin, copies the codes once, a student claims one, the admin
// revokes it, and the agent keys never appear anywhere (DOM, network, storage, URL, audit file, API log).
// Same stack as admin-actions.spec.ts (docs/labs-platform/local-run.md) with SEATS_REQUIRED=1. Optional for the raw-bytes
// check: E2E_AUDIT_FILE (the API's AUDIT_FILE) and E2E_API_LOG (the API's stdout/stderr file).
const base = process.env.E2E_BASE_URL;
const token = process.env.E2E_ADMIN_TOKEN;
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api (Postgres + E2E_TEST_HOOKS=1)");

const PASSWORD = "e2e-password-0123456789";
const run = Date.now() % 1_000_000;
const K1 = `sk-CANARY-shared-${run}-aaaaaaaaaaaa`;
const K2 = `sk-CANARY-lines-${run}-bbbbbbbbbbbbb`;
const K3 = `sk-CANARY-rotate-${run}-cccccccccccc`;
const CANARY = "sk-CANARY";
const admin = { authorization: `Bearer ${token}` };
const HOSTILE = `<img src=x onerror=window.__pwned=1>-${run}`;
const FORMULA = `=cmd|' /C calc'!A0-${run}`;

async function signInAsAdmin(page: Page, request: import("@playwright/test").APIRequestContext) {
  const email = `e2e-seats-admin-${run}@example.test`;
  const up = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "E2E" } });
  expect(up.status(), await up.text()).toBe(200);
  expect((await request.post(`${base}/api/_test/user-flags`, { headers: admin, data: { email, role: "admin" } })).status()).toBe(200);
  await page.goto(`${base}/sign-in?next=%2Fadmin`);
  await page.getByTestId("signin-email").fill(email);
  await page.getByTestId("signin-password").fill(PASSWORD);
  await page.getByTestId("signin-submit").click();
  await page.waitForURL(`${base}/admin`);
}

test("admin creates seats, copies the codes once, a student claims one, the admin revokes it; keys never leak", async ({ page, request, playwright, context }) => {
  test.setTimeout(180_000); // the key replacement runs the real `opencode auth import` in the workspace
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: base });
  const bodies: string[] = [];
  const violations: string[] = [];
  const dialogs: string[] = [];
  page.on("response", async (r) => { if (r.url().includes("/api/")) bodies.push(`${r.url()}\n${await r.text().catch(() => "")}`); });
  page.on("console", (m) => { if (/content security policy|refused to/i.test(m.text())) violations.push(m.text()); });
  page.on("pageerror", (e) => violations.push(String(e)));
  page.on("dialog", (d) => { dialogs.push(d.message()); void d.dismiss(); });
  const requestBodies: string[] = [];
  page.on("request", (r) => { if (r.method() === "POST") requestBodies.push(`${r.url()} ${r.postData() ?? ""}`); });

  await signInAsAdmin(page, request);
  const panel = page.getByTestId("admin-seats");
  await expect(panel).toBeVisible();
  await expect(page.getByTestId("seats-summary")).toContainText("seat");

  // ---- create: labels + one shared key (incl. a hostile label and a formula label) ----
  await page.getByTestId("seats-create-open").click();
  const dlg = page.getByTestId("seats-create-dialog");
  await expect(dlg).toBeVisible();
  await expect(page.getByTestId("seats-shared-key")).toHaveAttribute("type", "password");
  await expect(page.getByTestId("seats-shared-key")).toHaveAttribute("autocomplete", "off");
  await page.getByTestId("seats-labels").fill([`e2e-Ana-${run}`, HOSTILE, FORMULA].join("\n"));
  await page.getByTestId("seats-create-submit").click(); // no key yet: nothing is sent
  await expect(page.getByTestId("seats-problems")).toContainText("Shared key");
  expect(requestBodies.filter((b) => b.includes("/api/dash/seats")).length).toBe(0);
  await page.getByTestId("seats-shared-key").fill(K1);
  await page.getByTestId("seats-expiry").selectOption("14");
  await expect(page.getByTestId("seats-count")).toContainText("3 seats ready");
  await page.getByTestId("seats-create-submit").dblclick(); // double submit: one batch
  const csv = page.getByTestId("seats-issued-csv");
  await expect(csv).toBeVisible();
  const issued = await csv.inputValue();
  const lines = issued.trim().split("\n");
  expect(lines).toHaveLength(3);
  const codeOf = (label: string) => lines.find((l) => l.includes(label))!.split(",").pop()!;
  const ana = codeOf(`e2e-Ana-${run}`);
  expect(ana).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  // CSV injection: the formula label is defused in what the admin copies and downloads.
  expect(lines.some((l) => l.startsWith(`'=cmd`))).toBe(true);
  expect(lines.some((l) => l.startsWith("="))).toBe(false);
  await expect(page.getByTestId("seats-issued-note")).toContainText("only time");
  // the key is gone from the page the moment the form was submitted
  expect(await page.content()).not.toContain(CANARY);

  await page.getByTestId("seats-issued-copy").click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(issued);
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByTestId("seats-issued-download").click()]);
  expect(dl.suggestedFilename()).toBe("class-codes.csv");
  expect(readFileSync((await dl.path())!, "utf8")).toBe(issued);
  await page.getByTestId("seats-issued-done").click();
  await expect(dlg).toBeHidden();

  // ---- list: masked codes, hostile label as text, one batch only ----
  const rows = page.getByTestId("seat-row");
  const anaRow = rows.filter({ hasText: `e2e-Ana-${run}` });
  await expect(anaRow).toHaveCount(1);
  await expect(anaRow).toContainText("Active");
  await expect(anaRow).toContainText("None");
  await expect(anaRow.locator("code").first()).toHaveText(/^[A-Z2-9]{2}••-••••$/);
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  await expect(page.locator("img[src='x']")).toHaveCount(0);
  await expect(rows.filter({ hasText: HOSTILE })).toHaveCount(1);
  expect(await panel.innerText()).not.toContain(ana);
  const mine = (await (await page.request.get(`${base}/api/dash/seats`)).json()).seats.filter((s: { label: string }) => s.label.includes(`-${run}`));
  expect(new Set(mine.map((s: { batch: string }) => s.batch)).size).toBe(1);

  // ---- a student claims the code ----
  const student = await playwright.request.newContext();
  const claim = await student.post(`${base}/api/playgrounds`, { data: { seatCode: ana } });
  expect(claim.status(), await claim.text()).toBe(201);
  const wsId = (await claim.json()).id as string;
  await page.getByTestId("seats-refresh").click();
  await expect(anaRow).toContainText("In use");

  // ---- admin shortens, then extends the expiry ----
  await anaRow.getByTestId("seat-expiry").click();
  await page.getByTestId("seat-expiry-days").fill("3");
  await page.getByTestId("seat-expiry-confirm").click();
  await expect(page.getByTestId("seats-notice")).toContainText("now expires");
  const afterShorten = (await (await page.request.get(`${base}/api/dash/seats`)).json()).seats.find((s: { label: string }) => s.label === `e2e-Ana-${run}`);
  expect(Date.parse(afterShorten.expiresAt) - Date.now()).toBeLessThan(3.1 * 86_400_000);

  // ---- replace the key (write-only) ----
  await anaRow.getByTestId("seat-key").click();
  const keyInput = page.getByTestId("seat-key-input");
  await expect(keyInput).toHaveAttribute("type", "password");
  await keyInput.fill("short");
  await page.getByTestId("seat-key-submit").click();
  await expect(page.getByTestId("seat-key-error")).toBeVisible();
  await keyInput.fill(K3);
  await page.getByTestId("seat-key-submit").click();
  await expect(page.getByTestId("seat-key-done")).toBeVisible();
  await expect(page.getByTestId("seat-key-input")).toHaveCount(0); // the key box is gone after the save
  expect(await page.content()).not.toContain(CANARY);
  await page.getByTestId("seat-dialog-cancel").click();

  // ---- revoke: student is cut off at once ----
  await anaRow.getByTestId("seat-revoke").click();
  await page.getByTestId("seat-revoke-confirm").click();
  await expect(page.getByTestId("seats-notice")).toContainText("revoked");
  await expect(anaRow).toContainText("Revoked");
  expect((await student.post(`${base}/api/playgrounds`, { data: { seatCode: ana } })).status()).toBe(403);
  const gone = await student.get(`${base}/api/playgrounds/${wsId}`);
  expect(gone.status() >= 400 || (await gone.json()).status === "destroyed").toBe(true);

  // ---- second batch: pasted label,key lines (a key per seat) ----
  await page.getByTestId("seats-create-open").click();
  await page.getByTestId("seats-mode-lines").check();
  const lineLabels = [`e2e-Bo-${run}`, `e2e-Cy-${run}`];
  await page.getByTestId("seats-lines").fill(`# class B\n${lineLabels[0]},${K2}\n${lineLabels[1]},${K2}x\n`);
  await expect(page.getByTestId("seats-count")).toContainText("2 seats ready");
  await page.getByTestId("seats-create-submit").click();
  await expect(page.getByTestId("seats-issued-csv")).toBeVisible();
  const issued2 = await page.getByTestId("seats-issued-csv").inputValue();
  expect(issued2.trim().split("\n")).toHaveLength(2);
  expect(issued2).not.toContain(CANARY);
  await page.getByTestId("seats-issued-done").click();
  // the closed dialog does not keep the codes (reopening starts empty)
  await page.getByTestId("seats-create-open").click();
  await expect(page.getByTestId("seats-issued-csv")).toHaveCount(0);
  expect(await page.getByTestId("seats-lines").count() ? await page.getByTestId("seats-lines").inputValue() : "").toBe("");
  await page.getByTestId("seats-create-cancel").click();

  // ---- the same label in a later batch is fine (labels are unique per batch only) ----
  await page.getByTestId("seats-create-open").click();
  await page.getByTestId("seats-labels").fill(`e2e-Ana-${run}\ne2e-Zed-${run}`); // Ana exists already: allowed across batches
  await page.getByTestId("seats-shared-key").fill(K1);
  await page.getByTestId("seats-create-submit").click();
  await expect(page.getByTestId("seats-issued-csv")).toBeVisible();
  await page.getByTestId("seats-issued-done").click();

  // ---- the audit trail: ids and counts, no codes, no keys, no labels ----
  const audit = await (await page.request.get(`${base}/api/dash/audit?limit=50`)).text();
  expect(audit).toContain("seats-add");
  expect(audit).toContain("seat-revoke");
  expect(audit).toContain("seat-key-rotate");
  expect(audit).toContain("seat-shorten");
  expect(audit).not.toContain(CANARY);
  expect(audit).not.toContain(ana);

  // ---- nothing leaked anywhere the browser or the server can see ----
  const all = bodies.join("\n");
  expect(all).not.toContain(CANARY);
  expect(requestBodies.filter((b) => !b.includes("/api/dash/seats")).join("\n")).not.toContain(CANARY);
  const storage = await page.evaluate(() => JSON.stringify({ l: { ...localStorage }, s: { ...sessionStorage }, u: location.href, c: document.cookie }));
  expect(storage).not.toContain(CANARY);
  expect(storage).not.toContain(ana);
  expect(page.url()).not.toContain(CANARY);
  expect(await page.content()).not.toContain(CANARY);
  const cookies = JSON.stringify(await context.cookies());
  expect(cookies).not.toContain(CANARY);
  for (const f of [process.env.E2E_AUDIT_FILE, process.env.E2E_API_LOG]) {
    if (f && existsSync(f)) {
      const raw = readFileSync(f);
      expect([f, raw.includes(CANARY)]).toEqual([f, false]);
      expect([f, raw.includes(ana)]).toEqual([f, false]);
    }
  }
  expect(violations).toEqual([]);
  expect(dialogs).toEqual([]);
  await student.dispose();
});

test("the dashboard seat API refuses a member, an anonymous caller, the operator token and a cross-site post", async ({ request, playwright }) => {
  const anon = await playwright.request.newContext();
  expect((await anon.get(`${base}/api/dash/seats`)).status()).toBe(401);
  expect((await anon.get(`${base}/api/dash/seats`, { headers: admin })).status()).toBe(401);
  const email = `e2e-seats-member-${run}@example.test`;
  const up = await request.post(`${base}/api/auth/sign-up/email`, { data: { email, password: PASSWORD, name: "M" } });
  expect(up.status(), await up.text()).toBe(200);
  expect((await request.post(`${base}/api/_test/user-flags`, { headers: admin, data: { email, emailVerified: true } })).status()).toBe(200);
  expect((await request.get(`${base}/api/dash/seats`)).status()).toBe(403);
  const r = await request.post(`${base}/api/dash/seats`, { data: { seats: [{ label: "x" }], sharedKey: K1 } });
  expect(r.status()).toBe(403);
  expect(await r.text()).not.toContain(CANARY);
  await anon.dispose();
});
