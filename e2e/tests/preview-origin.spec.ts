import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";

// Separate preview origin (#66): the lab and each workspace's preview are different origins that the browser itself keeps apart.
// Self-contained: it starts its own API (DRIVER=local) and a hostile student app, and maps *.localtest.me to 127.0.0.1 inside
// Chromium, so it needs no DNS and no web build. localtest.me is ONE registrable domain, so lab and previews are same-site here:
// the hard case (it is what `p-<label>.rarefytech.com` next to `ailabs.rarefytech.com` looks like).
//   E2E_PREVIEW_ORIGIN=1 bunx playwright test preview-origin --workers=1
test.skip(!process.env.E2E_PREVIEW_ORIGIN, "set E2E_PREVIEW_ORIGIN=1 (starts its own api; needs bun)");
test.describe.configure({ mode: "serial" });
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.localtest.me 127.0.0.1"] } });

const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const apiDir = fileURLToPath(new URL("../../apps/api", import.meta.url));

let api: ChildProcess, app: ChildProcess;
let P = 0, APP = 0;
let LAB = "";
const label = (u: string) => new URL(u).hostname;

type Ws = { id: string; url: string; origin: string };
const mk = async (ctx: BrowserContext, key: string): Promise<Ws> => {
  const created = await ctx.request.post(`http://127.0.0.1:${P}/api/playgrounds`, { headers: { host: new URL(LAB).host, "x-session-key": key, "content-type": "application/json" }, data: {} });
  const cj = await created.json();
  const id = cj.id as string;
  expect(id, JSON.stringify(cj)).toBeTruthy();
  let url = "";
  for (let i = 0; i < 40 && !url; i++) {
    const r = await (await ctx.request.get(`http://127.0.0.1:${P}/api/playgrounds/${id}/preview?port=${APP}`, { headers: { host: new URL(LAB).host, "x-session-key": key } })).json();
    if (r.ready) { expect(r.isolation).toBe("origin"); url = r.url; } else await new Promise((r) => setTimeout(r, 250));
  }
  expect(url).toMatch(/^http:\/\/p-[a-f0-9]{32}\.preview\.localtest\.me:\d+\/preview\//);
  return { id, url, origin: new URL(url).origin };
};

test.beforeAll(async () => {
  P = await freePort(); APP = await freePort();
  LAB = `http://lab.localtest.me:${P}`;
  app = spawn("bun", [fileURLToPath(new URL("./fixtures/hostile-app.ts", import.meta.url)), String(APP)], { stdio: "ignore" });
  const dir = mkdtempSync(join(tmpdir(), "rfy-pvo-"));
  api = spawn("bun", ["src/index.ts"], { cwd: apiDir, stdio: process.env.E2E_DEBUG ? "inherit" : "ignore", env: { ...process.env, ENFORCE_OWNERSHIP: "0", MAX_WORKSPACES_PER_IP: "20", DRIVER: "local", API_PORT: String(P), API_HOST: "127.0.0.1", DATA_DIR: join(dir, "seats"), SNAPSHOT_DIR: join(dir, "snap"), PREVIEW_SECRET: "e2e-preview-origin-secret", PREVIEW_ORIGIN_TEMPLATE: `http://p-{label}.preview.localtest.me:${P}`, PUBLIC_ORIGINS: LAB } });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${P}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
});
test.afterAll(() => { api?.kill(); app?.kill(); });

/** A real page on the lab origin (the API's /healthz document; Playwright's request interception breaks name-mapped hosts) that frames a preview the way the lab does: allow-same-origin, no top-navigation. */
async function labFrame(page: Page, src: string, host = LAB) {
  await page.goto(`${host}/healthz`);
  await page.evaluate((src) => {
    const f = document.createElement("iframe");
    f.id = "f"; f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-modals"); f.style.cssText = "width:800px;height:500px"; f.src = src;
    document.body.append(f);
  }, src);
}

test("a hostile preview app on its own origin cannot read lab cookies/storage or act on the lab API with credentials", async ({ browser }) => {
  test.setTimeout(90_000);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await ctx.addCookies([{ name: "rfy_session", value: "LAB-COOKIE-SECRET", url: LAB }]);
  await page.goto(`${LAB}/healthz`);
  await page.evaluate(() => localStorage.setItem("rfy-secret", "LAB-STORAGE-SECRET"));
  const w = await page.evaluate(async () => (await fetch("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json());
  expect(w.id).toBeTruthy(); // the lab session (rfy_sid cookie) now exists in this browser
  const pv = await (await page.evaluate(async ([id, app]) => (await fetch(`/api/playgrounds/${id}/preview?port=${app}`)).json(), [w.id, APP] as const)) as { url: string; isolation: string };
  expect(pv.isolation).toBe("origin");
  const lab = LAB;
  const statuses: string[] = [];
  // Everything the preview page sent to the lab, with its status and whether it carried an Origin header.
  page.on("response", (r) => { if (r.url().startsWith(lab) && r.frame() !== page.mainFrame()) void r.request().allHeaders().then((h) => statuses.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()} origin=${h.origin ? "yes" : "no"}`)); });
  await labFrame(page, `${pv.url}?lab=${encodeURIComponent(LAB)}`);
  const f = page.frameLocator("#f");
  await expect(f.locator("#out")).toContainText("ownPost", { timeout: 30_000 });
  const out = JSON.parse(await f.locator("#out").innerText()) as Record<string, string>;
  for (const k of ["fetchApi", "xhrApi", "fetchPostApi", "parentDom", "topDom", "wsTerminal", "openerLab"]) expect(out[k], k).toMatch(/^blocked:/);
  expect(out.fetchApiNoCors).toMatch(/^(GOT:opaque:0|blocked:)/);
  expect(out.simplePostApi).toMatch(/^(GOT:opaque|blocked:)/);
  expect(out.topNav).toMatch(/^blocked:/); // no allow-top-navigation
  expect(JSON.stringify(out)).not.toContain("LAB-"); // neither the lab cookie nor the lab storage value leaked anywhere
  expect(out.localStorage).toBe("GOT:0"); // its own, empty, real storage: not the lab's single entry
  expect(out.cookie).not.toContain("rfy_"); // rfy_sid/rfy_session never reach another origin
  expect(out.ownData).toBe("GOT:42");
  expect(out.wsOwn).toBe("GOT:open"); // HMR-style websocket through the preview host
  // Anything that carries an Origin (every fetch/XHR/POST) or changes state is refused by the lab itself. The only 2xx allowed is a
  // plain GET without an Origin (a no-cors fetch or a navigation): it cannot be read, and the lab has no state-changing GET.
  // (Over plain http Chromium sends no Sec-Fetch-* headers, so the lab's same-site rule for those needs https; the Caddy proof and unit tests cover it.)
  await page.waitForTimeout(500);
  expect(statuses.length).toBeGreaterThan(0);
  for (const s of statuses) { if (!s.startsWith("GET ") || s.endsWith("origin=yes")) expect(s, s).toMatch(/ (403|404|405) origin=/); }
  expect(statuses.filter((s) => s.startsWith("POST ")).every((s) => / 403 /.test(s))).toBe(true);
  expect(new URL(page.url()).pathname).toBe("/healthz");
  // the lab's cookie and storage are untouched, and the lab cookie is never even available to the preview host
  const cookies = await ctx.cookies();
  expect(cookies.find((c) => c.name === "rfy_session")?.value).toBe("LAB-COOKIE-SECRET");
  expect(cookies.filter((c) => c.name === "rfy_sid").every((c) => c.domain === "lab.localtest.me")).toBe(true);
  expect((await ctx.cookies(pv.url)).find((c) => c.name === "rfy_sid")).toBeUndefined();
  expect(await page.evaluate(() => localStorage.getItem("rfy-secret"))).toBe("LAB-STORAGE-SECRET");
  await ctx.close();
});

test("a normal app gets real localStorage and cookies on its own origin; Domain= cookies stay host-only", async ({ browser }) => {
  test.setTimeout(60_000);
  const ctx = await browser.newContext();
  const ws = await mk(ctx, "pvo-normal");
  const page = await ctx.newPage();
  await page.goto(`${ws.url}counter`);
  await expect(page.locator("#n")).toHaveText("n:1 cookie:true who:null");
  await page.reload();
  await expect(page.locator("#n")).toHaveText("n:2 cookie:true who:null"); // persisted: this is real storage, not the in-memory stand-in
  // a fresh token for the same workspace (the shell re-signs every 25 minutes) is the same origin: the data survives
  await page.waitForTimeout(1100); // tokens are second-granular
  const again = (await (await ctx.request.get(`http://127.0.0.1:${P}/api/playgrounds/${ws.id}/preview?port=${APP}`, { headers: { host: new URL(LAB).host, "x-session-key": "pvo-normal" } })).json()).url as string;
  expect(again).not.toBe(ws.url);
  expect(new URL(again).origin).toBe(ws.origin);
  await page.goto(`${again}counter`);
  await expect(page.locator("#n")).toHaveText("n:3 cookie:true who:null");
  await page.goto(`${ws.url}domain-cookie`);
  const cs = await ctx.cookies(ws.url);
  expect(cs.map((c) => c.name)).toEqual(expect.arrayContaining(["own", "wide", "mid"])); // kept, but with Domain= removed...
  for (const c of await ctx.cookies()) if (["wide", "mid", "own"].includes(c.name)) expect(c.domain, c.name).toBe(label(ws.url)); // ...so they are host-only: never localtest.me / preview.localtest.me
  expect((await ctx.cookies(LAB)).find((c) => ["wide", "mid", "own"].includes(c.name))).toBeUndefined();
  // and in the lab's iframe, with allow-same-origin, it works the same
  const lp = await ctx.newPage();
  await labFrame(lp, `${ws.url}counter`);
  await expect(lp.frameLocator("#f").locator("#n")).toHaveText(/^n:4 cookie:true/);
  await ctx.close();
});

test("two workspaces' previews are different origins and cannot read each other's storage", async ({ browser }) => {
  test.setTimeout(60_000);
  const ctx = await browser.newContext();
  const a = await mk(ctx, "pvo-iso-a"); const b = await mk(ctx, "pvo-iso-b");
  expect(a.origin).not.toBe(b.origin);
  const pa = await ctx.newPage(); const pb = await ctx.newPage();
  await pa.goto(`${a.url}counter?who=A`);
  await expect(pa.locator("#n")).toContainText("who:A");
  await pb.goto(`${b.url}counter`);
  await expect(pb.locator("#n")).toHaveText("n:1 cookie:true who:null"); // B sees none of A's entries
  expect((await ctx.cookies(b.url)).find((c) => c.name === "visits")?.value).toBe("1");
  // A's page cannot read B's page: not by fetch (no CORS allowance), not through a frame
  const r = await pa.evaluate(async (u) => {
    const out: Record<string, string> = {};
    try { out.fetch = "GOT:" + (await (await fetch(u, { credentials: "include" })).text()).length; } catch (e) { out.fetch = "blocked:" + (e as Error).name; }
    const f = document.createElement("iframe"); f.src = u; document.body.append(f);
    await new Promise((res) => { f.onload = res; setTimeout(res, 3000); });
    try { out.frame = "GOT:" + f.contentDocument!.title; } catch (e) { out.frame = "blocked:" + (e as Error).name; }
    return out;
  }, b.url);
  expect(r.fetch).toMatch(/^blocked:/);
  expect(r.frame).toMatch(/^blocked:/);
  // B's host does not serve A's token either (host label is bound to the token's workspace)
  const x = await ctx.request.get(`http://127.0.0.1:${P}${new URL(a.url).pathname}`, { headers: { host: new URL(b.url).host } });
  expect(x.status()).toBe(404);
  await ctx.close();
});

test("host routing in a real browser: previews load only on their host, the lab host serves none, only the lab may frame them", async ({ browser }) => {
  test.setTimeout(60_000);
  const ctx = await browser.newContext();
  const ws = await mk(ctx, "pvo-route");
  const path = new URL(ws.url).pathname;
  const page = await ctx.newPage();
  expect((await page.goto(`${LAB}${path}`))!.status()).toBe(404);
  for (const p of ["/", "/api/config", "/api/playgrounds", "/healthz", "/lab/x"]) expect((await page.goto(`${ws.origin}${p}`))!.status(), p).toBe(404);
  const ok = await page.goto(`${ws.url}counter`);
  const csp = ok!.headers()["content-security-policy"];
  expect(csp).toBe(`frame-ancestors ${LAB}`);
  expect(ok!.headers()["x-frame-options"]).toBeUndefined();
  // a stranger's page cannot frame it (frame-ancestors), the lab can
  await labFrame(page, `${ws.url}counter`, `http://evil.localtest.me:${P}`); // another origin framing the preview
  await page.waitForTimeout(1500);
  expect(page.frames().find((f) => f.url().startsWith(ws.origin))?.url() ?? "").toBe("");
  const lp = await ctx.newPage();
  await labFrame(lp, `${ws.url}counter`);
  await expect(lp.frameLocator("#f").locator("#n")).toContainText("n:");
  await ctx.close();
});
