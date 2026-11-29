import adapter from "svelte-adapter-bun";
/** @type {import('@sveltejs/kit').Config} */
const config = {
  // csrf.checkOrigin stays ON (default). svelte-adapter-bun builds the request URL as https:// unless PROTOCOL_HEADER/ORIGIN say
  // otherwise, which is what production serves (Cloudflare -> Caddy). A local production build over plain http sets
  // PROTOCOL_HEADER=x-forwarded-proto (Caddy sends it) or ORIGIN=http://localhost:PORT. hooks.server.ts adds a host-based second layer.
  kit: { adapter: adapter() },
};

export default config;
