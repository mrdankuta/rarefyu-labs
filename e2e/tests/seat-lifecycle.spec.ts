import { expect, test } from "@playwright/test";
import { admin, base, newSeat, openWithCode, token } from "./fixtures/seats";

// Seat lifecycle UX (#63): reclaim on a second device moves the seat, expiry and revocation end it, each with a clear
// page and a way back in. Needs a running web + API with SEATS_REQUIRED=1 and the operator token:
//   E2E_BASE_URL=http://localhost:5173 E2E_ADMIN_TOKEN=... (API started with the same ADMIN_TOKEN)
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api with SEATS_REQUIRED=1");

// Claiming a seat installs the model key into the workspace (a real opencode import takes seconds, longer under load).
test.setTimeout(120_000);

// The landing page only has the class-code form when the API runs with SEATS_REQUIRED=1.
test.beforeAll(async ({ request }) => {
  const cfg = await request.get(`${base}/api/config`).then((r) => r.json()).catch(() => ({}));
  test.skip(!cfg.seatsRequired, "API must run with SEATS_REQUIRED=1");
});

test("opening the seat on a second device moves it: the first sees a clear message and can come back", async ({ browser, request }) => {
  const seat = await newSeat(request, "two-devices");
  const laptop = await (await browser.newContext()).newPage();
  const phone = await (await browser.newContext()).newPage();

  const id = await openWithCode(laptop, seat.code);
  await expect(laptop.getByTestId("seat-ended")).toHaveCount(0);
  await expect(laptop.getByText(id.slice(0, 8), { exact: true })).toBeVisible();

  // The same code on another device lands in the same workspace...
  expect(await openWithCode(phone, seat.code)).toBe(id);
  await expect(phone.getByTestId("seat-ended")).toHaveCount(0);
  await expect(phone.getByText(id.slice(0, 8), { exact: true })).toBeVisible();

  // ...and the first device is told, not left spinning.
  await laptop.reload();
  const msg = laptop.getByTestId("seat-ended");
  await expect(msg).toHaveAttribute("data-reason", "seat_moved");
  await expect(msg).toContainText("This seat was opened on another device");

  // Re-entering the code takes the seat back (same workspace), and now the phone is the one moved away.
  await laptop.getByTestId("reenter-code").fill(seat.code);
  await laptop.getByRole("button", { name: "Open workspace" }).click();
  await laptop.waitForURL(`${base}/lab/${id}`);
  await expect(laptop.getByTestId("seat-ended")).toHaveCount(0);
  await phone.reload();
  await expect(phone.getByTestId("seat-ended")).toHaveAttribute("data-reason", "seat_moved");
});

test("two tabs in one browser keep working", async ({ browser, request }) => {
  const seat = await newSeat(request, "two-tabs");
  const ctx = await browser.newContext();
  const a = await ctx.newPage();
  const b = await ctx.newPage();
  const id = await openWithCode(a, seat.code);
  expect(await openWithCode(b, seat.code)).toBe(id);
  await a.reload();
  await expect(a.getByTestId("seat-ended")).toHaveCount(0);
  await expect(a.getByText(id.slice(0, 8), { exact: true })).toBeVisible();
});

test("an expired class shows 'Your class has ended', and the code no longer opens anything", async ({ page, request }) => {
  const seat = await newSeat(request, "expiry");
  const id = await openWithCode(page, seat.code);
  const r = await request.post(`${base}/api/admin/seats/${seat.id}/expiry`, { headers: admin, data: { expiresInMin: 0 } });
  expect(r.ok()).toBe(true);
  await page.reload();
  const msg = page.getByTestId("seat-ended");
  await expect(msg).toHaveAttribute("data-reason", "seat_expired");
  await expect(msg).toContainText("Your class has ended");
  // re-entering the same (expired) code explains why instead of failing silently
  await page.getByTestId("reenter-code").fill(seat.code);
  await page.getByRole("button", { name: "Open workspace" }).click();
  await expect(page.getByTestId("reenter-error")).toContainText("expired");
  expect((await page.request.get(`${base}/api/playgrounds/${id}/files`)).status()).toBe(404);
});

test("a revoked seat shows the instructor message at once", async ({ page, request }) => {
  const seat = await newSeat(request, "revoked");
  await openWithCode(page, seat.code);
  expect((await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin })).ok()).toBe(true);
  await page.reload();
  await expect(page.getByTestId("seat-ended")).toHaveAttribute("data-reason", "seat_revoked");
  await expect(page.getByTestId("seat-ended")).toContainText("ended by your instructor");
});

test("Leave / Hibernate preserves seat files on resume, while explicit delete requires DELETE confirmation and removes them", async ({ page, request }) => {
  const seat = await newSeat(request, "hibernate-flow");
  const id = await openWithCode(page, seat.code);

  // Header shows Leave / Hibernate instead of destructive Stop
  const exitBtn = page.getByTestId("workspace-exit-btn");
  await expect(exitBtn).toBeVisible();
  await expect(exitBtn).toContainText("Leave / Hibernate");
  await expect(page.locator("header").getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);

  // Save a learner file
  const put = await page.request.put(`${base}/api/playgrounds/${id}/files/content`, {
    data: { path: "saved-note.txt", content: "persisted across hibernate" },
  });
  expect(put.ok()).toBe(true);

  // Hibernate & leave returns to / with paused resume bar
  await exitBtn.click();
  await expect(page.getByTestId("workspace-exit-menu")).toBeVisible();
  await page.getByTestId("action-hibernate").click();
  await page.waitForURL(`${base}/`);
  await expect(page.getByText("Your workspace is paused — your files are saved.")).toBeVisible();

  // Re-entering the same seat code resumes the workspace with files intact
  expect(await openWithCode(page, seat.code)).toBe(id);
  const fileAfterResume = await page.request.get(`${base}/api/playgrounds/${id}/files/content?path=saved-note.txt`);
  expect(fileAfterResume.ok()).toBe(true);
  expect((await fileAfterResume.json()).content).toBe("persisted across hibernate");

  // Explicit delete requires typing DELETE and removes the workspace + files
  await page.getByTestId("workspace-exit-btn").click();
  await page.getByTestId("action-delete-open").click();
  const dialog = page.getByTestId("delete-workspace-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("permanently deletes");
  const confirmBtn = page.getByTestId("delete-confirm-btn");
  await expect(confirmBtn).toBeDisabled();
  await page.getByTestId("delete-confirm-input").fill("DELETE");
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();
  await page.waitForURL(`${base}/`);

  // Re-entering the seat code now starts a fresh workspace without the deleted file
  const freshId = await openWithCode(page, seat.code);
  expect(freshId).not.toBe(id);
  const oldFile = await page.request.get(`${base}/api/playgrounds/${freshId}/files/content?path=saved-note.txt`);
  expect(oldFile.status()).toBe(404);
});
