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
export function mountAuth(app: Hono<any>, getHandler: () => (req: Request) => Promise<Response> | Response) {
  app.all("/api/auth/*", async (c) => {
    const path = c.req.path;
    const post = c.req.method === "POST";
    const signIn = post && path.startsWith("/api/auth/sign-in/");
    const signUp = post && path.startsWith("/api/auth/sign-up/");
    const ip = clientIp(c);
    const failCfg = RATES.authFail();
    const refuse = (retryAfterSec: number) => {
      c.header("Retry-After", String(retryAfterSec));
      c.header("Cache-Control", "no-store");
      return c.json(rateLimitedBody(retryAfterSec, "auth"), 429);
    };
    if (signIn) {
      const peek = limiter.peek(`auth-fail:${ip}`, failCfg);
      if (!peek.ok) return refuse(peek.retryAfterSec);
    }
    if (signUp) {
      const hit = limiter.take(`auth-signup:${ip}`, RATES.authSignup());
      if (!hit.ok) return refuse(hit.retryAfterSec);
    }
    const res = await getHandler()(c.req.raw);
    if (signIn && res.status >= 400) limiter.take(`auth-fail:${ip}`, failCfg);
    const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers: new Headers(res.headers) });
    out.headers.set("Cache-Control", "no-store");
    return out;
  });
}
