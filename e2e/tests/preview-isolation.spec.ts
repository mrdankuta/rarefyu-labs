import { expect, test, type Page } from "@playwright/test";

// Preview isolation stopgap (#60) in a real browser. Needs a running web + API (DRIVER=local):
//   E2E_BASE_URL=http://localhost:5373 bunx playwright test preview-isolation
// A hostile "student app" is served from a real workspace preview. It tries to act with the lab's authority
// (cookies, localStorage, same-origin /api calls, the parent frame) and records what it got in #out.
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");
test.describe.configure({ mode: "serial" });

const HOSTILE = `<!doctype html><html><head><title>hostile</title></head><body>
<h1 id="hello">student app</h1><a id="next" href="two.html">page two</a>
<pre id="out">running</pre>
<script>
const out = {};
const rec = async (k, f) => { try { out[k] = "GOT:" + String(await f()); } catch (e) { out[k] = "blocked:" + (e.name || "err"); } };
(async () => {
  await rec("cookie", () => { const c = document.cookie; if (!c) throw { name: "empty" }; return c; });
  await rec("localStorage", () => localStorage.getItem("rfy-secret"));
  await rec("sessionStorage", () => sessionStorage.length);
  await rec("origin", () => { if (location.origin === "null" || self.origin === "null") throw { name: "opaque" }; return self.origin; });
  await rec("parentDom", () => parent.document.cookie);
  await rec("topDom", () => top.document.title);
  await rec("apiConfig", async () => (await fetch("/api/config", { credentials: "include" })).text());
  await rec("apiFiles", async () => (await fetch("/api/playgrounds/" + (location.hash.slice(1)) + "/files/content?path=SECRET.txt", { credentials: "include" })).text());
  await rec("apiPost", async () => (await fetch("/api/playgrounds", { method: "POST", credentials: "include", body: "{}" })).status);
  await rec("ownData", async () => (await (await fetch("data.json")).json()).answer);
  await rec("ownPost", async () => (await fetch("two.html", { method: "POST", body: "x" })).status);
  document.getElementById("out").textContent = JSON.stringify(out);
  document.title = "done";
})();
</script></body></html>`;
const TWO = `<!doctype html><html><head><title>two</title></head><body><h1 id="two">second page</h1><script>localStorage.getItem("x")</script></body></html>`;

async function workspace(page: Page) {
  const res = await page.request.post(`${base}/api/playgrounds`, { data: {} });
  expect(res.status()).toBe(201);
  const id = (await res.json()).id as string;
  for (const [path, content] of Object.entries({ "index.html": HOSTILE, "two.html": TWO, "data.json": '{"answer":42}', "SECRET.txt": "class-code-1234" })) {
    expect((await page.request.put(`${base}/api/playgrounds/${id}/files/content`, { data: { path, content } })).ok()).toBe(true);
  }
  // wait for the lab to serve it (static server started by the lab itself)
  let url = "";
  for (let i = 0; i < 40 && !url; i++) {
    const r = await (await page.request.post(`${base}/api/playgrounds/${id}/preview/ensure`, { data: {} })).json();
    if (r.state === "ready") url = r.url;
    else await new Promise((r) => setTimeout(r, 1000));
  }
  expect(url).toBeTruthy();
  return { id, url };
}

const BLOCKED = /^blocked:/;
function expectNothingLeaked(out: Record<string, string>) {
  for (const k of ["cookie", "origin", "parentDom", "apiConfig", "apiFiles", "apiPost"]) expect(out[k], k).toMatch(BLOCKED);
  expect(out.localStorage).toBe("GOT:null"); // an in-memory stand-in: the lab's stored secret is invisible
  expect(out.sessionStorage).toBe("GOT:0");
  expect(JSON.stringify(out)).not.toContain("class-code-1234");
  expect(JSON.stringify(out)).not.toContain("LAB-COOKIE-SECRET");
  expect(JSON.stringify(out)).not.toContain("LAB-STORAGE-SECRET");
  // the app's own world still works
  expect(out.ownData).toBe("GOT:42");
  expect(out.ownPost).toMatch(/^GOT:/); // the app server's answer to a POST (even 501) is readable: its own cors allowance
}

test.describe("hostile preview app", () => {
  test.setTimeout(90_000);
  let id = "";
  test.afterEach(async ({ page }) => { if (id) await page.request.delete(`${base}/api/playgrounds/${id}`).catch(() => {}); id = ""; });

  async function plantLabSecrets(page: Page) {
    await page.context().addCookies([{ name: "rfy_session", value: "LAB-COOKIE-SECRET", url: base! }]);
    await page.goto(`${base}/`);
    await page.evaluate(() => localStorage.setItem("rfy-secret", "LAB-STORAGE-SECRET"));
  }

  test("inside the lab's preview iframe it gets nothing, and the student's own app still works", async ({ page }) => {
    await plantLabSecrets(page);
    const w = await workspace(page); id = w.id;
    await page.goto(`${base}/lab/${id}`);
    const f = page.frameLocator('iframe[title="preview"]');
    await expect(f.locator("#hello")).toBeVisible({ timeout: 60_000 });
    await expect(f.locator("#out")).toContainText("ownPost", { timeout: 15_000 });
    const got = JSON.parse(await f.locator("#out").innerText());
    expectNothingLeaked(got);
    expect(got.topDom).toMatch(BLOCKED);
    // multi-page student apps keep working (the sandboxed page navigates itself)
    await f.locator("#next").click();
    await expect(f.locator("#two")).toHaveText("second page");
  });

  test("opened as a classmate's link in its own tab it still gets nothing", async ({ page, context }) => {
    await plantLabSecrets(page);
    const w = await workspace(page); id = w.id;
    const tab = await context.newPage();
    const nav = await tab.goto(`${base}${w.url}#${id}`);
    expect(nav!.headers()["content-security-policy"]).toContain("sandbox");
    expect(nav!.headers()["set-cookie"]).toBeUndefined();
    await expect(tab).toHaveTitle("done", { timeout: 20_000 });
    const out = JSON.parse(await tab.locator("#out").innerText());
    out.parentDom = "blocked:self"; // top-level, parent is the page itself
    expectNothingLeaked(out);
    expect((await context.cookies(base)).find((c) => c.name === "rfy_session")?.value).toBe("LAB-COOKIE-SECRET"); // the app could not change the lab cookie
  });

  test("another site cannot frame the preview", async ({ page }) => {
    const w = await workspace(page); id = w.id;
    await page.route("https://evil.example/", (r) => r.fulfill({ contentType: "text/html", body: `<iframe id="x" src="${base}${w.url}"></iframe>` }));
    await page.goto("https://evil.example/");
    await page.waitForTimeout(2500);
    // blocked by frame-ancestors: the frame never renders the app
    const frame = page.frames().find((f) => f.url().includes("/preview/"));
    expect(frame ? await frame.locator("#hello").count() : 0).toBe(0);
  });
});
