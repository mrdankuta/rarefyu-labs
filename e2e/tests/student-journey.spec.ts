import { expect, test, type Page } from "@playwright/test";
import { admin, base, newSeat, openWithCode, token } from "./fixtures/seats";

// One realistic student journey with ALL the hardening on (#69, parent #56). A regression net: if a later change breaks
// the student experience as a whole, this fails first. Run it against a production-shaped local stack (see
// docs/labs-platform/local-run.md, "Student journey regression"): SEATS_REQUIRED=1, a strong ADMIN_TOKEN, class-day rate
// limits and per-IP cap at their defaults, GRADING_ENABLED unset, no PUBLIC_ORIGINS, E2E_BASE_URL + E2E_ADMIN_TOKEN set.
test.skip(!base || !token, "set E2E_BASE_URL and E2E_ADMIN_TOKEN to a running web+api with SEATS_REQUIRED=1");
test.setTimeout(150_000); // target well under 90 s; claiming a seat imports the model key into a real opencode

test.beforeAll(async ({ request }) => {
  const cfg = await request.get(`${base}/api/config`).then((r) => r.json()).catch(() => ({}));
  test.skip(!cfg.seatsRequired, "API must run with SEATS_REQUIRED=1");
});

const VIEWPORT = { width: 1500, height: 900 };
async function student(browser: import("@playwright/test").Browser) {
  const ctx = await browser.newContext({ viewport: VIEWPORT });
  // Classic layout (explorer + editor + terminal on screen at once); seeded once per tab, like panes.spec.
  await ctx.addInitScript(() => { try { if (!sessionStorage.getItem("rfy_e2e_seeded")) { localStorage.setItem("rfy_layout", "classic"); sessionStorage.setItem("rfy_e2e_seeded", "1"); } } catch { /* blocked */ } });
  return ctx;
}
const terminal = (p: Page) => p.getByRole("textbox", { name: "Terminal input" });
async function run(p: Page, cmd: string) {
  await terminal(p).click();
  await p.keyboard.type(`${cmd}\n`);
}
const screen = (p: Page) => p.locator(".xterm-rows");
const workspaces = async (request: import("@playwright/test").APIRequestContext) => {
  const r = await request.get(`${base}/api/admin/workspaces`, { headers: admin });
  expect(r.status()).toBe(200);
  return ((await r.json()).workspaces as { id: string }[]).map((w) => w.id).sort();
};

test("a student's whole day works with every hardening switch on", async ({ browser, request }) => {
  const seat = await newSeat(request, "journey");
  const gradeSeat = await newSeat(request, "journey-grade");
  const laptop = await (await student(browser)).newPage();
  const tag = `J${Date.now() % 1_000_000}`;
  let id = "";

  try {
    await test.step("1 open the lab, enter the class code, land in a workspace", async () => {
      id = await openWithCode(laptop, seat.code);
      expect(id).toMatch(/^[0-9a-f-]{36}$/);
      await expect(laptop.getByText(id.slice(0, 8), { exact: true })).toBeVisible();
      await expect(laptop.getByTestId("seat-ended")).toHaveCount(0);
      await expect(laptop.getByTestId("workspace-unavailable")).toHaveCount(0);
    });

    await test.step("2 the terminal connects and runs a command", async () => {
      await run(laptop, `echo hi-${tag}-$((6*7))`);
      await expect(screen(laptop).getByText(`hi-${tag}-42`).last()).toBeVisible({ timeout: 30_000 });
    });

    await test.step("3 create + edit a file in the files/editor panel; it persists across a reload", async () => {
      await laptop.getByRole("button", { name: "new file" }).click();
      await laptop.getByLabel("new file name").fill("notes.txt");
      await laptop.getByLabel("new file name").press("Enter");
      await laptop.locator(".cm-content").click();
      await laptop.keyboard.type(`journey ${tag}`);
      await laptop.getByRole("button", { name: "Save" }).click();
      await expect.poll(async () => (await (await laptop.request.get(`${base}/api/playgrounds/${id}/files/content?path=notes.txt`)).json()).content).toBe(`journey ${tag}`);
      await laptop.reload();
      await laptop.getByText("notes.txt", { exact: true }).first().click();
      await expect(laptop.locator(".cm-content")).toContainText(`journey ${tag}`);
    });

    await test.step("4 after the reload the terminal is back in the SAME workspace, scrollback intact", async () => {
      await expect(laptop.getByText(id.slice(0, 8), { exact: true })).toBeVisible();
      expect(laptop.url()).toBe(`${base}/lab/${id}`);
      await expect(screen(laptop).getByText(`hi-${tag}-42`).last()).toBeVisible({ timeout: 30_000 }); // reattached session replays it
      await run(laptop, `ls notes.txt && echo still-${tag}`);
      await expect(screen(laptop).getByText(`still-${tag}`).last()).toBeVisible({ timeout: 30_000 });
    });

    await test.step("5 a small preview app renders in the sandboxed preview iframe", async () => {
      await run(laptop, `echo '<h1 id="t">App ${tag}</h1>' > index.html`);
      await expect.poll(async () => (await (await laptop.request.get(`${base}/api/playgrounds/${id}/files/content?path=index.html`)).json()).content, { timeout: 30_000 }).toContain(`App ${tag}`);
      await run(laptop, "python3 -m http.server 3000"); // the student starts their app; the pane goes live by itself
      await laptop.getByRole("tab", { name: "Preview" }).click();
      const frame = laptop.frameLocator('iframe[title="preview"]');
      await expect(frame.locator("#t")).toHaveText(`App ${tag}`, { timeout: 60_000 });
      await expect(laptop.locator('iframe[title="preview"]')).toHaveAttribute("sandbox", /.+/);
      await laptop.getByRole("tab", { name: "Code" }).click();
      await terminal(laptop).click();
      await laptop.keyboard.press("Control+c"); // stop the app: a local-driver workspace shares the host's port 3000 with the next run
      await expect(screen(laptop).getByText(/KeyboardInterrupt|Keyboard interrupt/).last()).toBeVisible({ timeout: 15_000 });
    });

    await test.step("6 Grade says it is unavailable (GRADING_ENABLED unset) and nothing crashes", async () => {
      // The class-code landing page opens playgrounds; a graded lesson is started through the API under a second seat.
      const page = await (await student(browser)).newPage();
      const res = await page.request.post(`${base}/api/playgrounds`, { data: { track: "demo-agent", seatCode: gradeSeat.code } });
      expect(res.status()).toBe(201);
      await page.goto(`${base}/lab/${(await res.json()).id}`);
      await page.getByRole("button", { name: "Submit for grade" }).click();
      await page.getByRole("button", { name: "submit", exact: true }).click();
      await expect(page.getByText("Grading is unavailable right now")).toBeVisible({ timeout: 30_000 });
      await expect(page.getByTestId("workspace-unavailable")).toHaveCount(0);
      await expect(terminal(page)).toBeVisible();
      await page.context().close();
    });

    const phone = await (await student(browser)).newPage();
    await test.step("7 the same code in a second browser: the first is told its seat moved, the second has the same workspace and files", async () => {
      expect(await openWithCode(phone, seat.code)).toBe(id);
      await expect(phone.getByTestId("seat-ended")).toHaveCount(0);
      await expect(phone.getByText("notes.txt", { exact: true }).first()).toBeVisible();
      await expect(phone.getByText("index.html", { exact: true }).first()).toBeVisible();
      await laptop.reload();
      const msg = laptop.getByTestId("seat-ended");
      await expect(msg).toHaveAttribute("data-reason", "seat_moved");
      await expect(msg).toContainText("This seat was opened on another device");
    });

    await test.step("8 a foreign Origin is refused on a state-changing route while the lab itself works", async () => {
      const route = `${base}/api/playgrounds/${id}/preview/ensure`;
      const evil = await phone.request.post(route, { data: {}, headers: { origin: "https://evil.example" } });
      expect(evil.status()).toBe(403);
      expect((await evil.json()).code).toBe("bad_origin");
      expect((await phone.request.post(route, { data: {}, headers: { origin: new URL(base!).origin } })).status()).toBe(200);
      await expect(phone.getByTestId("workspace-unavailable")).toHaveCount(0);
    });

    await test.step("9 an unknown /lab/<uuid> is a clean not-found and creates no workspace", async () => {
      const before = await workspaces(request);
      const fake = crypto.randomUUID();
      await phone.goto(`${base}/lab/${fake}`);
      await expect(phone.getByTestId("workspace-unavailable")).toContainText("Workspace not found");
      const after = await workspaces(request);
      expect(after).toEqual(before);
      expect(after).not.toContain(fake);
      expect(after).toContain(id);
      await phone.goto(`${base}/lab/${id}`); // and the student's own workspace is still theirs
      await expect(phone.getByText(id.slice(0, 8), { exact: true })).toBeVisible();
    });

    await test.step("10 the admin revokes the seat: the open session ends with the revoked message", async () => {
      expect((await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin })).ok()).toBe(true);
      await phone.reload();
      const msg = phone.getByTestId("seat-ended");
      await expect(msg).toHaveAttribute("data-reason", "seat_revoked");
      await expect(msg).toContainText("ended by your instructor");
    });
  } finally {
    await request.delete(`${base}/api/admin/seats/${seat.id}`, { headers: admin }).catch(() => {});
    await request.delete(`${base}/api/admin/seats/${gradeSeat.id}`, { headers: admin }).catch(() => {});
  }
});
