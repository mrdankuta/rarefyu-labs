import type { Hono } from "hono";
import { clientIp } from "./client-ip";
import { RATES, limiter, rateLimitedBody } from "./rate-limit";

/**
 * Better-Auth endpoints under /api/auth/* (sign-up, sign-in, sign-out, session). Two additions on top of the library:
 *  - failed sign-ins are counted per real client IP with the same limiter as the other abuse limits (#64). A budget
 *    spent means 429 + Retry-After, even for a correct password, until the bucket refills (online guessing is slow;
 *    admins sign in a handful of times a day). Successful sign-ins spend nothing.
 *  - sign-ups spend from a second per-IP bucket (an open sign-up must not be a free account factory).
 * Every response is Cache-Control: no-store (they carry session cookies).
 */
/** Lower-cased, trimmed email from a JSON sign-in body (capped so a huge body is not buffered for this), or null. */
async function accountKey(req: Request): Promise<string | null> {
  try {
    const text = await req.clone().text();
    if (text.length > 4096) return null;
    const e = JSON.parse(text)?.email;
    return typeof e === "string" && e.length <= 320 ? e.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

const QUERY_CREDENTIAL_KEYS = new Set(["password", "newpassword", "currentpassword", "pass", "pwd"]);

export function mountAuth(app: Hono<any>, getHandler: () => (req: Request) => Promise<Response> | Response) {
  app.all("/api/auth/*", async (c) => {
    const path = c.req.path;
    const post = c.req.method === "POST";
    const signIn = post && path.startsWith("/api/auth/sign-in/");
    const signUp = post && path.startsWith("/api/auth/sign-up/");
    // A credential in a URL lands in history, access logs and Referer. Never let one reach the library on any method, and never echo it.
    const q = new URL(c.req.url).searchParams;
    if ([...q.keys()].some((k) => QUERY_CREDENTIAL_KEYS.has(k.toLowerCase()))) {
      c.header("Cache-Control", "no-store");
      return c.json({ error: "credentials are never accepted in the URL", code: "credentials_in_url" }, 400);
    }
    const ip = clientIp(c);
    const failCfg = RATES.authFail();
    const refuse = (retryAfterSec: number) => {
      c.header("Retry-After", String(retryAfterSec));
      c.header("Cache-Control", "no-store");
      return c.json(rateLimitedBody(retryAfterSec, "auth"), 429);
    };
    // Account key: the (normalised) email in the body. Slows distributed guessing against ONE account that the per-IP
    // bucket cannot see. Budget is generous (a person never gets near it); trade-off and break-glass are in vps-deploy-notes.md.
    // Ceiling on every auth call from one IP (also stops hammering of get-session / sign-out).
    const all = limiter.take(`auth-req:${ip}`, RATES.authReq());
    if (!all.ok) return refuse(all.retryAfterSec);
    const acct = signIn ? await accountKey(c.req.raw) : null;
    const acctCfg = RATES.authFailAccount();
    if (signIn) {
      const peek = limiter.peek(`auth-fail:${ip}`, failCfg);
      if (!peek.ok) return refuse(peek.retryAfterSec);
      if (acct) {
        const ap = limiter.peek(`auth-fail-acct:${acct}`, acctCfg);
        if (!ap.ok) return refuse(ap.retryAfterSec);
      }
    }
    if (signUp) {
      const hit = limiter.take(`auth-signup:${ip}`, RATES.authSignup());
      if (!hit.ok) return refuse(hit.retryAfterSec);
    }
    let res = await getHandler()(c.req.raw);
    // The library answers a bare 500 when the database or its tables are missing (migration not run): say so plainly.
    if (res.status >= 500 && res.status !== 503) {
      console.error(`[auth] ${path} answered ${res.status}: is the database up and migrated? (bun packages/auth/src/migrate.ts)`);
      res = Response.json({ error: "sign-in is unavailable right now", code: "auth_unavailable" }, { status: 503 });
    }
    if (signIn && res.status >= 400) {
      limiter.take(`auth-fail:${ip}`, failCfg);
      if (acct) limiter.take(`auth-fail-acct:${acct}`, acctCfg);
    }
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
    out.headers.set("Cache-Control", "no-store");
    return out;
  });
}
