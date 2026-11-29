import { expect, type APIRequestContext, type Page } from "@playwright/test";

// Shared by the seat specs: create a seat through the operator API and claim it through the class-code form.
// Needs E2E_BASE_URL, and E2E_ADMIN_TOKEN (the API started with the same ADMIN_TOKEN and SEATS_REQUIRED=1).
export const base = process.env.E2E_BASE_URL;
export const token = process.env.E2E_ADMIN_TOKEN;
export const admin = { authorization: `Bearer ${token}` };

export async function newSeat(request: APIRequestContext, label: string) {
  const res = await request.post(`${base}/api/admin/seats`, { headers: admin, data: { seats: [{ label, key: "sk-e2e-lifecycle-key-0001" }] } });
  expect(res.status()).toBe(201);
  return (await res.json()).seats[0] as { id: string; code: string };
}

export async function openWithCode(page: Page, code: string) {
  await page.goto(`${base}/`);
  await page.getByLabel("Class code").fill(code);
  await page.getByRole("button", { name: "Open workspace" }).click();
  await page.waitForURL(/\/lab\/[\w-]+$/, { timeout: 60_000 });
  return page.url().split("/").pop()!;
}
