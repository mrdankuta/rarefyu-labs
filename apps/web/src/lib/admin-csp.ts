import { createHash } from "node:crypto";

/**
 * A strict Content-Security-Policy for /admin (#72 review). The admin page renders strings students control (workspace
 * ids, lab ids, seat labels, emails), so even though Svelte escapes everything, the page also carries a policy that stops
 * a missed escape from running: no inline event handlers, no eval, no foreign scripts, no framing, no outbound
 * connections except to our own origin.
 *
 * Inline scripts are allowed by hash and only two kinds: the theme bootstrap in app.html and SvelteKit's own hydration
 * bootstrap (it contains `__sveltekit_`). Any other inline script in the response is not hashed in.
 */
export const isAdminPath = (pathname: string) => /^\/admin(\/|$)/.test(pathname);
/** The same policy also guards the sign-in form: it takes a password, and `form-action 'self'` stops an injected form from sending it elsewhere. */
export const isStrictCspPath = (pathname: string) => isAdminPath(pathname) || /^\/sign-in(\/|$)/.test(pathname);

const INLINE = /<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
const THEME_BOOTSTRAP = /^try\{var t=localStorage\.getItem\("rfy_theme"\)/;

function hashes(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(INLINE)) {
    const body = m[1] ?? "";
    if (THEME_BOOTSTRAP.test(body.trim()) || body.includes("__sveltekit_")) out.add(`'sha256-${createHash("sha256").update(body).digest("base64")}'`);
  }
  return [...out];
}

export function adminCsp(html: string, dev: boolean): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes(html).join(" ")}`.trim(),
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", // Svelte/Kit emit style attributes; the fonts stylesheet is third-party (app.html)
    "font-src https://fonts.gstatic.com",
    "img-src 'self' data:",
    `connect-src 'self'${dev ? " ws: wss:" : ""}`,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}
