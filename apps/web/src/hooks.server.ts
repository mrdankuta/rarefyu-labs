import type { Handle } from "@sveltejs/kit";

/** The admin page and sign-in carry per-user state: never cacheable by browsers, Cloudflare or any shared cache. */
const NO_STORE = /^\/(admin|sign-in)(\/|$)/;

export const handle: Handle = async ({ event, resolve }) => {
  const res = await resolve(event);
  if (NO_STORE.test(event.url.pathname)) res.headers.set("Cache-Control", "no-store");
  return res;
};
