// Review/QA attacks on the proxy (spec #67): things a compromised API could try that the basic policy tests do not cover.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startProxy } from "../src/server";
import { CFG, fakeUpstream, goodCreate, request, tmpDir } from "./helpers";
import { join } from "node:path";

const t = tmpDir();
const enc = new TextEncoder();
const dec = new TextDecoder();
const EXEC = "e".repeat(64);
// Name lookups: rfy-foreign exists WITHOUT the workspace label (e.g. an operator's container), rfy-mine has it.
const up = fakeUpstream(t.dir, (kind, ref) => {
  if (ref === "rfy-foreign" || ref === "rfy-foreign-home") return { other: "1" };
  if (ref === "rfy-mine" || ref === "rfy-mine-home") return { "rfy.workspace": "mine" };
  if (ref === EXEC || ref === "e".repeat(64)) return { "rfy.workspace": "mine" };
  return null;
});
const sock = join(t.dir, "proxy.sock");
let proxy: { stop(): void };
beforeAll(() => { proxy = startProxy({ listen: sock, upstream: up.path, ...CFG, quiet: true, headTimeoutMs: 300, idleTimeoutMs: 600, maxConnections: 8 }); });
afterAll(() => { proxy.stop(); up.stop(); t.rm(); });

async function denied(method: string, target: string, body?: unknown) {
  const before = up.seen.length;
  const r = await request(sock, method, target, body);
  expect(r.status).toBe(403);
  expect(up.seen.length).toBe(before);
}

describe("case-variant / unicode-variant JSON keys (Go decodes keys case-insensitively, last wins)", () => {
  const url = "/containers/create?name=rfy-abc123";
  const hostVariants: [string, unknown][] = [
    ["runtime", ""], ["RUNTIME", ""], ["networkmode", ""], ["capdrop", []], ["readonlyrootfs", false], ["securityopt", []],
    ["binds", []], ["memory", 0], ["pidslimit", 0], ["ſecurityOpt", []], ["Runtime", ""],
  ];
  for (const [k, v] of hostVariants) {
    test(`HostConfig.${JSON.stringify(k)} next to the real key`, async () => {
      const b = goodCreate();
      (b.HostConfig as any)[k] = v;
      await denied("POST", url, b);
    });
  }
  for (const [k, v] of [["user", ""], ["image", ""], ["labels", {}], ["hostconfig", {}], ["cmd", []]] as [string, unknown][]) {
    test(`top-level ${k} next to the real key`, async () => {
      const b = goodCreate();
      (b as any)[k] = v;
      await denied("POST", url, b);
    });
  }
  test("raw JSON with an escaped duplicate key", async () => {
    const raw = JSON.stringify(goodCreate()).replace('"Runtime":"runsc"', '"Runtime":"runsc","\\u0072untime":""');
    expect(raw).toContain("untime");
    await denied("POST", url, raw);
  });
  test("non-ASCII letter that Go folds onto an ASCII one (U+017F long s, U+212A kelvin)", async () => {
    const raw = JSON.stringify(goodCreate()).replace('"SecurityOpt":', '"\\u017fecurityOpt":[],"SecurityOpt":');
    expect(raw).toContain("u017f");
    await denied("POST", "/containers/create?name=rfy-abc123", raw);
  });
  test("exec create: case variants", async () => {
    await denied("POST", "/containers/rfy-mine/exec", { Cmd: ["id"], cmd: [], user: "" });
  });
  test("network create: case variants", async () => {
    await denied("POST", "/networks/create", { Name: "rfy-q1", name: "", Labels: { "rfy.workspace": "q1" }, Options: { "com.docker.network.bridge.name": "rfyws0123456789" }, options: {} });
  });
  test("what is forwarded is the validated object re-serialised, never the client's bytes", async () => {
    const good = goodCreate();
    // duplicate exact key + whitespace + a leading BOM-free but oddly spaced document
    const raw = JSON.stringify(good).replace('"Privileged":false', '"Privileged":true,"Privileged":false');
    const spaced = `  \n${raw.replace('"HostConfig":{', '"HostConfig" :\n {\n  ')}\n `;
    const r = await request(sock, "POST", "/containers/create?name=rfy-abc123", spaced);
    expect(r.status).toBe(200);
    const fwd = up.seen.at(-1)!;
    expect(fwd.body).toBe(JSON.stringify(JSON.parse(spaced)));
    expect(fwd.headers["content-length"]).toBe(String(enc.encode(fwd.body).length));
  });
});

describe("empty-array meaning: MaskedPaths/ReadonlyPaths [] disable the default masks", () => {
  for (const k of ["MaskedPaths", "ReadonlyPaths"]) {
    test(`${k}: [] is refused (null/absent only)`, async () => {
      await denied("POST", "/containers/create?name=rfy-abc123", goodCreate("abc123", {}, { [k]: [] }));
    });
  }
});

describe("HTTP Upgrade must not turn the connection into an unfiltered tunnel", () => {
  async function smuggle(startBody: string, followUp: string) {
    const before = up.seen.length;
    let out = "";
    const s = await Bun.connect({ unix: sock, socket: { data(_s, d) { out += dec.decode(d); }, close() {}, end() {}, error() {} } });
    s.write(enc.encode(`POST /exec/${EXEC}/start HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: ${startBody.length}\r\n\r\n${startBody}`));
    await Bun.sleep(150);
    s.write(enc.encode(followUp));
    await Bun.sleep(300);
    s.end();
    return { out, reached: up.seen.slice(before) };
  }
  test("Detach:true start (engine answers 200, does not hijack) then a raw privileged create", async () => {
    const evil = JSON.stringify(goodCreate("abc123", {}, { Privileged: true }));
    const follow = `POST /containers/create?name=rfy-evil HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${evil.length}\r\n\r\n${evil}`;
    const r = await smuggle(JSON.stringify({ Detach: true }), follow);
    expect(r.reached.filter((x) => x.target.includes("/containers/create"))).toHaveLength(0);
  });
  test("a real hijack (101) still tunnels", async () => {
    const r = await smuggle(JSON.stringify({ Detach: false, Tty: false }), "hello-stream");
    expect(r.out).toContain("101");
    expect(r.out).toContain("hello-stream");
  });
});

describe("names are verified against the engine, not just the rfy- prefix", () => {
  test("exec into a non-lab container that happens to be named rfy-*", async () => {
    await denied("POST", "/containers/rfy-foreign/exec", { Cmd: ["id"] });
  });
  test("inspect / stop / rm / start / logs of it", async () => {
    await denied("GET", "/containers/rfy-foreign/json");
    await denied("POST", "/containers/rfy-foreign/stop");
    await denied("DELETE", "/containers/rfy-foreign?force=1");
    await denied("POST", "/containers/rfy-foreign/start");
    await denied("GET", "/containers/rfy-foreign/logs?stdout=1");
  });
  test("network and volume with an rfy- name but no workspace label", async () => {
    await denied("DELETE", "/networks/rfy-foreign");
    await denied("GET", "/networks/rfy-foreign");
    await denied("DELETE", "/volumes/rfy-foreign-home");
    await denied("GET", "/volumes/rfy-foreign-home");
  });
  test("a labelled rfy- container is fine, and a missing one is forwarded so the engine says 404", async () => {
    expect((await request(sock, "POST", "/containers/rfy-mine/exec", { Cmd: ["id"] })).status).toBe(200);
    expect((await request(sock, "DELETE", "/containers/rfy-gone?force=1")).status).toBe(200);
    expect((await request(sock, "DELETE", "/networks/rfy-gone")).status).toBe(200);
    expect((await request(sock, "DELETE", "/volumes/rfy-gone-home?force=1")).status).toBe(200);
  });
});

describe("the proxy cannot be wedged", () => {
  const open = async () => {
    let closed = false;
    const s = await Bun.connect({ unix: sock, socket: { data() {}, close() { closed = true; }, end() { closed = true; }, error() { closed = true; } } });
    return { s, closed: () => closed };
  };
  test("a half-sent head (slowloris) is dropped", async () => {
    const c = await open();
    c.s.write(enc.encode("GET /_ping HTTP/1.1\r\nHost: do"));
    await Bun.sleep(900);
    expect(c.closed()).toBe(true);
  });
  test("a body that never finishes is dropped", async () => {
    const c = await open();
    c.s.write(enc.encode('POST /containers/create?name=rfy-abc123 HTTP/1.1\r\nHost: docker\r\nContent-Length: 500\r\n\r\n{"a"'));
    await Bun.sleep(900);
    expect(c.closed()).toBe(true);
  });
  test("an idle connection is dropped", async () => {
    const c = await open();
    await Bun.sleep(1500);
    expect(c.closed()).toBe(true);
  });
  test("connection cap: idle sockets cannot starve real clients forever", async () => {
    const hogs = [];
    for (let i = 0; i < 20; i++) hogs.push(await open());
    await Bun.sleep(50);
    const refused = hogs.filter((h) => h.closed()).length;
    expect(refused).toBeGreaterThanOrEqual(10); // cap is 8
    await Bun.sleep(1500); // timeouts free the slots again
    expect((await request(sock, "GET", "/_ping")).status).toBe(200);
  });
});

describe("`docker inspect rfy-<name>` falls back to the image endpoint when the container is gone", () => {
  test("GET /images/rfy-x/json is forwarded (so the engine answers 404), other image calls stay denied", async () => {
    expect((await request(sock, "GET", "/v1.56/images/rfy-contract-x-1a2b/json")).status).toBe(200);
    await denied("GET", "/images/alpine/json");
    await denied("GET", "/images/json");
    await denied("GET", "/images/rfy-x/history");
    await denied("DELETE", "/images/rfy-x");
    await denied("POST", "/images/rfy-x/tag");
  });
});

describe("`docker inspect rfy-<name>` also falls back to a volume of that exact name", () => {
  test("GET /volumes/rfy-x is forwarded when nothing carries that name, refused when something unlabelled does; DELETE stays -home only", async () => {
    expect((await request(sock, "GET", "/v1.56/volumes/rfy-gone-uuid")).status).toBe(200);
    await denied("GET", "/volumes/rfy-foreign");
    await denied("DELETE", "/volumes/rfy-gone-uuid");
    await denied("GET", "/volumes/pgdata");
  });
});
