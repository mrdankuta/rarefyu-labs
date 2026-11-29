import { expect, test } from "@playwright/test";
// QA for #67 (local only, not committed): a real workspace through the docker proxy.
const base = process.env.E2E_BASE_URL!;
test.use({ viewport: { width: 1500, height: 900 }, launchOptions: { slowMo: 150 } });
test("workspace lifecycle through the docker proxy", async ({ page }) => {
  test.setTimeout(240_000);
  const shot = (n: string) => page.screenshot({ path: `/tmp/claude-1000/qa-67/${n}.png` });
  await page.addInitScript(() => { localStorage.setItem("rfy_layout", "classic"); });
  await page.goto(`${base}/`);
  await shot("01-home");
  await page.getByRole("button", { name: /Open a playground/ }).click();
  await page.waitForURL(/\/lab\//);
  await page.locator(".dock").waitFor({ timeout: 90_000 });
  const id = page.url().split("/lab/")[1]!.split(/[/?#]/)[0]!;
  console.log("workspace", id);
  await shot("02-workspace-open");
  // terminal (exec hijack)
  await page.getByRole("textbox", { name: "Terminal input" }).click();
  await page.keyboard.type("echo proxy-ok-$(id -u) && ls /home/student | head -3\n");
  await expect(page.locator(".xterm-rows").getByText(/proxy-ok-1001/).last()).toBeVisible({ timeout: 20_000 });
  await shot("03-terminal");
  // files + preview + snapshot via the API the UI uses
  const api = (p: string, init?: RequestInit) => page.request.fetch(`${base}/api${p}`, init as any);
  const w = await api(`/playgrounds/${id}/files`);
  console.log("files list", w.status());
  const wr = await api(`/playgrounds/${id}/files/hello.txt`, { method: "PUT", data: { content: "hi from qa" } } as any);
  console.log("file write", wr.status());
  const rd = await api(`/playgrounds/${id}/files/hello.txt`);
  console.log("file read", rd.status(), (await rd.text()).slice(0, 80));
  await page.keyboard.type("python3 -m http.server 8080 --bind 0.0.0.0 >/dev/null 2>&1 &\n").catch(() => {});
  await page.waitForTimeout(1500);
  await shot("04-files-preview");
  console.log("snapshot", (await api(`/playgrounds/${id}/snapshot`)).status());
  await api(`/playgrounds/${id}`, { method: "DELETE" } as any);
  await shot("05-after-destroy");
});
