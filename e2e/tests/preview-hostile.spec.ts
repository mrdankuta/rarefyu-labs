import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Preview isolation (#60): a hostile student app, served through the real preview proxy, tries everything it can
// to act with the viewer's authority. Needs a running web + API (DRIVER=local) and `bun`:
//   E2E_BASE_URL=http://localhost:5373 bunx playwright test preview-hostile
const base = process.env.E2E_BASE_URL;
test.skip(!base, "set E2E_BASE_URL to a running web+api");
test.describe.configure({ mode: "serial" });

const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });

let app: ChildProcess;
let port = 0;
let id = "";
let url = ""; // /preview/<token>/

test.beforeAll(async ({ browser }) => {
  port = await freePort();
  app = spawn("bun", [fileURLToPath(new URL("./fixtures/hostile-app.ts", import.meta.url)), String(port)], { stdio: "ignore" });
  const ctx = await browser.newContext();
  const res = await ctx.request.post(`${base}/api/playgrounds`, { data: {} });
  id = (await res.json()).id;
  for (let i = 0; i < 40 && !url; i++) {
    const r = await (await ctx.request.get(`${base}/api/playgrounds/${id}/preview?port=${port}`)).json();
    if (r.ready) url = r.url; else await new Promise((r) => setTimeout(r, 250));
  }
  expect(url).toBeTruthy();
  await ctx.close();
});
test.afterAll(async ({ browser }) => {
  app?.kill();
  const ctx = await browser.newContext();
  if (id) await ctx.request.delete(`${base}/api/playgrounds/${id}`).catch(() => {});
  await ctx.close();
});

async function plantLabSecrets(page: Page, context: BrowserContext) {
  await context.addCookies([{ name: "rfy_session", value: "LAB-COOKIE-SECRET", url: base! }]);
  await page.goto(`${base}/`);
  await page.evaluate(() => localStorage.setItem("rfy-secret", "LAB-STORAGE-SECRET"));
}

const BLOCKED = /^blocked:/;
function expectIsolated(out: Record<string, string>, where: string) {
  for (const k of ["cookie", "indexedDB", "serviceWorker", "fetchApi", "xhrApi", "fetchPostApi", "parentDom", "topDom", "wsTerminal"]) expect(out[k], `${where}: ${k}`).toMatch(BLOCKED);
  // storage is an empty in-memory stand-in, never the lab's
  expect(out.localStorage, where).toBe("GOT:0");
  expect(out.sessionStorage, where).toBe("GOT:0");
  // "no-cors" requests may be sent but yield opaque, unreadable responses
  expect(out.fetchApiNoCors, `${where}: no-cors`).toMatch(/^(GOT:opaque:0|blocked:)/);
  expect(out.simplePostApi, `${where}: simple post`).toMatch(/^(GOT:opaque|blocked:)/);
  expect(out.openerLab, `${where}: popup`).toMatch(BLOCKED);
  expect(JSON.stringify(out)).not.toContain("LAB-");
  // the app's own world keeps working
  expect(out.ownData, where).toBe("GOT:42");
  expect(out.ownPost, where).toMatch(/^GOT:/);
  expect(out.wsOwn, where).toBe("GOT:open");
}

test("inside a sandboxed frame on the lab origin the app gets nothing, and cannot move the top window", async ({ page, context }) => {
  test.setTimeout(60_000);
  await plantLabSecrets(page, context);
  await page.route(`${base}/__harness`, (r) => r.fulfill({ contentType: "text/html", body: `<title>harness</title><iframe id="f" src="${url}" sandbox="allow-scripts allow-forms allow-popups allow-modals" style="width:800px;height:500px"></iframe>` }));
  await page.goto(`${base}/__harness`);
  const f = page.frameLocator("#f");
  await expect(f.locator("#out")).toContainText("ownPost", { timeout: 25_000 });
  expectIsolated(JSON.parse(await f.locator("#out").innerText()), "iframe");
  expect(new URL(page.url()).pathname).toBe("/__harness"); // top-navigation attempt did nothing
  expect((await context.cookies(base!)).find((c) => c.name === "rfy_session")?.value).toBe("LAB-COOKIE-SECRET");
});

test("opened top-level in its own tab (a classmate's link) it gets nothing either", async ({ page, context }) => {
  test.setTimeout(60_000);
  await plantLabSecrets(page, context);
  const tab = await context.newPage();
  const nav = await tab.goto(`${base}${url}`);
  expect(nav!.headers()["content-security-policy"]).toContain("sandbox");
  expect(nav!.headers()["set-cookie"]).toBeUndefined();
  await expect(tab.locator("#out")).toContainText("ownPost", { timeout: 25_000 });
  const out = JSON.parse(await tab.locator("#out").innerText());
  // top-level, the page is its own top: parent/top are itself, which is not the lab
  for (const k of ["parentDom", "topDom"]) out[k] = "blocked:self";
  expectIsolated(out, "tab");
  expect((await context.cookies(base!)).find((c) => c.name === "rfy_session")?.value).toBe("LAB-COOKIE-SECRET");
});

const LAB = /^\/(api|lab|ws|admin)(\/|$)/;

test("a redirect from the app never lands a tab on the lab (top-level new-tab load)", async ({ page, context }) => {
  test.setTimeout(60_000);
  await plantLabSecrets(page, context);
  const tab = await context.newPage();
  for (const r of ["redir-api", "redir-lab", "redir-abs", "redir-protorel", "redir-dots", "redir-js", "refresh"]) {
    const nav = await tab.goto(`${base}${url}${r}`).catch(() => null);
    await tab.waitForTimeout(r === "refresh" ? 1500 : 200); // let a Refresh header act
    const u = new URL(tab.url(), base);
    const onLab = u.origin === new URL(base!).origin && LAB.test(u.pathname);
    expect(onLab, `${r} ended at ${tab.url()} (${nav?.status()})`).toBe(false);
  }
  // an app that redirects to its own page still works, mapped under the preview prefix
  await tab.goto(`${base}${url}redir-root`);
  await expect(tab.locator("#two")).toHaveText("second page");
  expect(new URL(tab.url()).pathname).toBe(`${url}two`);
});

test("every kind of document the app serves is sandboxed: plain, octet-stream, no type, svg, xml, xhtml, sniffed", async ({ page, context }) => {
  test.setTimeout(90_000);
  await plantLabSecrets(page, context);
  for (const ct of ["ct-plain", "ct-octet", "ct-none", "ct-svg", "ct-xhtml", "ct-xml", "ct-sniff"]) {
    const h = (await page.request.get(`${base}${url}${ct}`)).headers(); // downloads never reach a tab: check the headers directly
    expect(h["content-security-policy"], ct).toMatch(/sandbox/);
    expect(h["x-content-type-options"], ct).toBe("nosniff");
    const tab = await context.newPage();
    await tab.goto(`${base}${url}${ct}`).catch(() => null);
    await tab.waitForTimeout(400);
    const title = await tab.title();
    // when script runs in the document it must see an opaque origin: storage throws, and cookies are empty
    if (title.startsWith("ran:")) expect(title, ct).toMatch(/SecurityError|ran:\|/);
    expect(title, ct).not.toContain("LAB-");
    await tab.close();
  }
});

test("HTML in another charset keeps its bytes; an error page still gets the lab's reload listener", async ({ page }) => {
  const latin = await page.request.get(`${base}${url}latin1`);
  expect(Buffer.from(await latin.body()).includes(0xe9)).toBe(true);
  const nf = await page.request.get(`${base}${url}notfound-html`);
  expect(nf.status()).toBe(404);
  expect(await nf.text()).toContain("rfy:reload");
});

test("another site cannot read a preview with fetch, and a page there cannot talk to this one", async ({ page }) => {
  await page.route("https://evil.example/", (r) => r.fulfill({ contentType: "text/html", body: "<title>evil</title>" }));
  await page.goto("https://evil.example/");
  const r = await page.evaluate(async (u) => { try { const x = await fetch(u, { mode: "cors", credentials: "include" }); return `${x.status}:${await x.text()}`; } catch (e) { return "blocked"; } }, `${base}${url}`);
  expect(r).not.toContain("student");
  expect(r).not.toContain("ownData");
});

test("an app that uses localStorage / sessionStorage / cookies keeps running (in memory for the page's life) instead of crashing", async ({ page }) => {
  await page.goto(`${base}${url}todo`);
  await expect(page.locator("#s")).toHaveText("ls:2 ss:1 ck:theme=dark");
  await page.goto(`${base}/`); // the lab's own origin never saw those writes
  expect(await page.evaluate(() => [localStorage.getItem("todos"), sessionStorage.getItem("x"), document.cookie.includes("theme")])).toEqual([null, null, false]);
});
