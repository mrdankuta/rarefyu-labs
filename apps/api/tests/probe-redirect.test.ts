import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import { clearPlaygrounds } from "../src/playgrounds";
import { ensurePreview } from "../src/preview-start";
import type { ExecDriver } from "../src/drivers/types";

// Readiness probes run on the API host against a student's port. A student's server can answer with a redirect to
// an internal address (metadata service, the API itself...). Probes must never follow it. Policy: a 3xx is an
// answer from a listening server, so it counts as READY, but the Location target is never requested.
let sentinelHits = 0;
const sentinel = Bun.serve({ port: 0, fetch: () => { sentinelHits++; return new Response("internal"); } });
const redirector = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${sentinel.port}/secret` } }) });
afterAll(() => { sentinel.stop(true); redirector.stop(true); });
beforeEach(() => { sentinelHits = 0; clearPlaygrounds(); });

describe("preview readiness probes never follow redirects", () => {
  test("ensurePreview (chat layout auto-start probe)", async () => {
    const fake = { address: async () => ({ host: "127.0.0.1", port: redirector.port }), previewPort: async () => 3000 } as unknown as ExecDriver;
    const r = await ensurePreview("probe-redirect", { driver: fake });
    expect(r.state).toBe("ready");
    expect(sentinelHits).toBe(0);
  });

  test("GET /api/playgrounds/:id/preview (signed-URL readiness probe)", async () => {
    const created = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "probe-k" }, body: "{}" });
    const { id } = await created.json();
    const orig = driver.address.bind(driver);
    (driver as any).address = async () => ({ host: "127.0.0.1", port: redirector.port });
    try {
      const res = await app.request(`/api/playgrounds/${id}/preview?port=3000`, { headers: { "x-session-key": "probe-k" } });
      expect((await res.json()).ready).toBe(true);
      expect(sentinelHits).toBe(0);
    } finally {
      (driver as any).address = orig;
      await driver.destroy(id);
    }
  });
});
