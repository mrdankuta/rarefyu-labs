import { expect, test } from "@playwright/test";

// Workspace routes resume only: a made-up id gives a clean not-found page and creates nothing; the owner's
// refresh lands in their own workspace. Needs a running web + API: E2E_BASE_URL=http://localhost:5173
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");

test("unknown workspace id shows not-found and creates nothing", async ({ page }) => {
  const fake = crypto.randomUUID();
  await page.goto(`${base}/lab/${fake}`);
  await expect(page.getByTestId("workspace-unavailable")).toContainText("Workspace not found");
  expect((await page.request.get(`${base}/api/playgrounds/${fake}`)).status()).toBe(404);
  expect((await page.request.get(`${base}/api/playgrounds/${fake}/files`)).status()).toBe(404);
});

test("refresh lands in the same workspace", async ({ page }) => {
  const res = await page.request.post(`${base}/api/playgrounds`, { data: {} });
  expect(res.status()).toBe(201);
  const id = (await res.json()).id;
  await page.goto(`${base}/lab/${id}`);
  await expect(page.getByTestId("workspace-unavailable")).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(id.slice(0, 8))).toBeVisible();
  await expect(page.getByTestId("workspace-unavailable")).toHaveCount(0);
});

test("a stopped workspace shows not-found on reload", async ({ page }) => {
  const res = await page.request.post(`${base}/api/playgrounds`, { data: {} });
  const id = (await res.json()).id;
  await page.goto(`${base}/lab/${id}`);
  expect((await page.request.delete(`${base}/api/playgrounds/${id}`)).ok()).toBe(true);
  await page.reload();
  await expect(page.getByTestId("workspace-unavailable")).toBeVisible();
});
