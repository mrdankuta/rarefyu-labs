import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test, type BrowserContext } from "@playwright/test";

// Review of #66: a hostile student's preview page on a SAME-SITE origin (p-<label>.preview.localtest.me next to lab.localtest.me, the
// shape of p-x.rarefytech.com next to ailabs.rarefytech.com) tries to take over the lab's session cookie with document.cookie, which no
// header rewriting in the proxy can stop. Everything runs over real TLS (a throwaway self-signed certificate) behind a small
// https-front.ts that plays Caddy's part (TLS + X-Forwarded-Proto: https), so Secure / __Host- cookies and Sec-Fetch-* headers behave as in production.
//   E2E_PREVIEW_ORIGIN=1 bunx playwright test preview-origin-attack --workers=1
test.skip(!process.env.E2E_PREVIEW_ORIGIN, "set E2E_PREVIEW_ORIGIN=1 (starts its own api; needs bun)");
test.describe.configure({ mode: "serial" });
const FRONT = 20000 + Math.floor(Math.random() * 20000);
test.use({ ignoreHTTPSErrors: true, launchOptions: { args: ["--host-resolver-rules=MAP *.localtest.me 127.0.0.1"] } });

const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const apiDir = fileURLToPath(new URL("../../apps/api", import.meta.url));
let api: ChildProcess, app: ChildProcess, front: ChildProcess;
let API = 0, APP = 0;
const LAB = `https://lab.localtest.me:${FRONT}`;

test.beforeAll(async () => {
  API = await freePort(); APP = await freePort();
  app = spawn("bun", [fileURLToPath(new URL("./fixtures/hostile-app.ts", import.meta.url)), String(APP)], { stdio: "ignore" });
  const dir = mkdtempSync(join(tmpdir(), "rfy-pva-"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=lab.localtest.me", "-addext", "subjectAltName=DNS:lab.localtest.me,DNS:*.preview.localtest.me", "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
  front = spawn("bun", [fileURLToPath(new URL("./fixtures/https-front.ts", import.meta.url)), String(FRONT), String(API), join(dir, "k.pem"), join(dir, "c.pem")], { stdio: "ignore" });
  api = spawn("bun", ["src/index.ts"], { cwd: apiDir, stdio: process.env.E2E_DEBUG ? "inherit" : "ignore", env: { ...process.env, ENFORCE_OWNERSHIP: "1", MAX_WORKSPACES_PER_IP: "50", DRIVER: "local", API_PORT: String(API), API_HOST: "127.0.0.1", DATA_DIR: join(dir, "seats"), SNAPSHOT_DIR: join(dir, "snap"), PREVIEW_SECRET: "e2e-attack-secret", PREVIEW_ORIGIN_TEMPLATE: `https://p-{label}.preview.localtest.me:${FRONT}`, PUBLIC_ORIGINS: LAB } });
  for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${API}/healthz`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
});
test.afterAll(() => { api?.kill(); app?.kill(); front?.kill(); });

const sidName = async (ctx: BrowserContext) => (await ctx.cookies(LAB)).find((c) => /rfy_sid$/.test(c.name));
async function student(ctx: BrowserContext) {
  const page = await ctx.newPage();
  await page.goto(`${LAB}/healthz`);
  const w = await page.evaluate(async () => (await fetch("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json()) as { id: string };
  expect(w.id, JSON.stringify(w)).toBeTruthy();
  const pv = await (await page.evaluate(async ([id, app]) => (await fetch(`/api/playgrounds/${id}/preview?port=${app}`)).json(), [w.id, APP] as const)) as { url: string };
  return { page, id: w.id, url: pv.url };
}

test("cookie tossing: a preview page cannot replace or shadow the victim's lab session with the attacker's", async ({ browser }) => {
  test.setTimeout(90_000);
  const attacker = await browser.newContext(); const victim = await browser.newContext();
  const a = await student(attacker);
  const asid = (await sidName(attacker))!;
  expect(asid, "attacker has a session cookie: " + JSON.stringify(await attacker.cookies())).toBeTruthy();
  const v = await student(victim);
  const vsid = (await sidName(victim))!;
  expect(vsid.value).not.toBe(asid.value);
  expect(vsid.httpOnly).toBe(true);
  expect(vsid.secure).toBe(true);
  expect(vsid.name).toBe("__Host-rfy_sid"); // a name that a Domain= cookie can neither set nor shadow
  // The victim opens the attacker's preview link (a classmate's shared link). Its page tosses the attacker's own session id.
  const p = await victim.newPage();
  await p.goto(`${a.url}toss?sid=${asid.value}&parent=localtest.me`);
  await expect(p.locator("#r")).toHaveText("tossed");
  // The victim goes back to the lab and works: the lab must still see the victim's own session.
  const own = await v.page.evaluate(async (id) => (await fetch(`/api/playgrounds/${id}/files`)).status, v.id);
  expect(own, "victim keeps access to its own workspace").toBe(200);
  // The browser accepted the plain-named Domain cookies (they ride along to the lab host) but not a __Host- one, and the lab ignores the former.
  const toLab = (await victim.cookies(LAB)).filter((c) => /rfy_sid$/.test(c.name));
  expect(toLab.some((c) => c.name === "rfy_sid" && c.value === asid.value), "the toss did land in the jar, so the proof above is not vacuous").toBe(true);
  expect(toLab.filter((c) => c.name === "__Host-rfy_sid").map((c) => c.value)).toEqual([vsid.value]);
  await victim.close();
  // Session fixation: a victim with NO session yet gets the toss first, then starts working in the lab. The workspace must be the victim's.
  const fresh = await browser.newContext();
  const fp = await fresh.newPage();
  await fp.goto(`${a.url}toss?sid=${asid.value}&parent=localtest.me`);
  await expect(fp.locator("#r")).toHaveText("tossed");
  const fv = await student(fresh);
  const fsid = (await fresh.cookies(LAB)).find((c) => c.name === "__Host-rfy_sid")!;
  expect(fsid.value).not.toBe(asid.value); // a new, server-minted session, not the one the page pushed
  const stolen = await attacker.request.get(`${LAB}/api/playgrounds/${fv.id}/files`);
  expect(stolen.status(), "the attacker must not read the victim's workspace").toBe(403);
  await attacker.close(); await fresh.close();
});

test("over TLS, same-site: a hostile preview page cannot reach or read the lab (Sec-Fetch-* in play), and the lab never answers its requests", async ({ browser }) => {
  test.setTimeout(90_000);
  const ctx = await browser.newContext();
  const v = await student(ctx);
  const page = v.page;
  const statuses: string[] = [];
  page.on("response", (r) => { if (r.url().startsWith(LAB) && r.frame() !== page.mainFrame()) void r.request().allHeaders().then((h) => statuses.push(`${r.request().method()} ${new URL(r.url()).pathname} ${r.status()} site=${h["sec-fetch-site"] ?? "-"} mode=${h["sec-fetch-mode"] ?? "-"}`)); });
  await page.evaluate((src) => {
    const f = document.createElement("iframe");
    f.id = "f"; f.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms allow-popups allow-modals"); f.style.cssText = "width:800px;height:500px"; f.src = src;
    document.body.append(f);
  }, `${v.url}?lab=${encodeURIComponent(LAB)}`);
  const f = page.frameLocator("#f");
  await expect(f.locator("#out")).toContainText("ownPost", { timeout: 30_000 });
  const out = JSON.parse(await f.locator("#out").innerText()) as Record<string, string>;
  for (const k of ["fetchApi", "xhrApi", "fetchPostApi", "parentDom", "topDom", "wsTerminal", "openerLab", "topNav"]) expect(out[k], k).toMatch(/^blocked:/);
  expect(out.fetchApiNoCors).toMatch(/^(GOT:opaque:0|blocked:)/); // opaque: unreadable
  expect(out.cookie, "the lab's cookie is not visible to the preview").not.toContain("rfy_sid");
  expect(out.localStorage).toBe("GOT:0");
  // every request that reached the lab from the preview page was a same-site sub-resource request: refused, none answered with 2xx
  await page.waitForTimeout(500);
  expect(statuses.length).toBeGreaterThan(0);
  for (const s of statuses) expect(s, s).toMatch(/ (403|404|405) site=/);
  expect(new URL(page.url()).origin).toBe(LAB);
  // the page cannot be tricked by the app into a read of the lab with a classic no-cors embed either (img/script/css): nothing readable
  const embed = await page.frameLocator("#f").locator("body").evaluate(async (_b, lab) => {
    const r: Record<string, string> = {};
    r.img = await new Promise((res) => { const i = new Image(); i.onload = () => res("loaded"); i.onerror = () => res("error"); i.src = lab + "/api/config"; });
    r.script = await new Promise((res) => { const s = document.createElement("script"); s.onload = () => res("loaded"); s.onerror = () => res("error"); s.src = lab + "/api/config"; document.head.append(s); });
    return r;
  }, LAB);
  expect(embed).toEqual({ img: "error", script: "error" }); // the lab refuses same-site sub-resource requests outright (403), so not even a timing/size oracle
  await ctx.close();
});
