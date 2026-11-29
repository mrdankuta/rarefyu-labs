// Test fixture: a tiny reverse proxy that plays Caddy's part for the e2e specs: it keeps the browser's Host header and adds
// X-Forwarded-Proto: https (the API issues Secure / __Host- cookies only for requests that arrive that way).
//   bun https-front.ts <listen-port> <api-port> [<key.pem> <cert.pem>]   (with a key and certificate it terminates TLS, as Caddy does)
const [listen, api] = [Number(process.argv[2]), Number(process.argv[3])];
const tls = process.argv[4] && process.argv[5] ? { key: Bun.file(process.argv[4]), cert: Bun.file(process.argv[5]) } : undefined;
Bun.serve({
  port: listen,
  tls,
  async fetch(req) {
    const u = new URL(req.url);
    const h = new Headers(req.headers);
    h.set("x-forwarded-proto", "https");
    h.delete("x-forwarded-for");
    const up = await fetch(`http://127.0.0.1:${api}${u.pathname}${u.search}`, { method: req.method, headers: h, body: req.body, redirect: "manual", // @ts-expect-error bun
      duplex: "half" });
    const out = new Headers(up.headers); out.delete("content-length"); out.delete("content-encoding");
    return new Response(up.body, { status: up.status, headers: out });
  },
});
