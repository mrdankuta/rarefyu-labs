import adapter from "svelte-adapter-bun";
/** @type {import('@sveltejs/kit').Config} */
const config = {
  // checkOrigin off: hooks.server.ts applies the API's host-based Origin rule (the node sees http behind Caddy's TLS).
  kit: { adapter: adapter(), csrf: { checkOrigin: false } },
};

export default config;
