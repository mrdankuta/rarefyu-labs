import { describe, expect, test, beforeEach } from "bun:test";
import { app } from "../src/app";
import { clearPlaygrounds } from "../src/playgrounds";
import { assertNewDirPath } from "../src/drivers/paths";

const H = { "content-type": "application/json", "x-session-key": "mkdir1" };

async function makePlayground() {
  const res = await app.request("/api/playgrounds", { method: "POST", headers: H, body: JSON.stringify({}) });
  expect(res.status).toBe(201);
  return (await res.json()).id as string;
}
const mkdir = (id: string, path: unknown, raw?: string) =>
  app.request(`/api/playgrounds/${id}/files/mkdir`, { method: "POST", headers: H, body: raw ?? JSON.stringify({ path }) });
const put = (id: string, path: string) =>
  app.request(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: H, body: JSON.stringify({ path, content: "" }) });
const tree = async (id: string) => (await (await app.request(`/api/playgrounds/${id}/tree`)).json()) as { entries: { path: string; type: string }[] };

beforeEach(() => clearPlaygrounds());

describe("assertNewDirPath (pure)", () => {
  test("accepts plain nested names", () => {
    for (const p of ["a", "a/b/c", "my folder/x y", "src/lib"]) expect(() => assertNewDirPath(p)).not.toThrow();
  });
  test("rejects hostile or unsupported names", () => {
    const bad = ["", "/", "/abs", "a//b", "a/./b", "a/../b", "..", "../x", "a/..", ".hidden", "a/.git", "a\0b", "a\\b", "a/b/", "x".repeat(256),
      Array.from({ length: 20 }, () => "d").join("/"), "a".repeat(1100), "a\nb", "a\tb"];
    for (const p of bad) expect(() => assertNewDirPath(p), JSON.stringify(p)).toThrow();
  });
});

describe("POST /files/mkdir", () => {
  test("creates a real empty folder (no .gitkeep) and nested parents; shows in the tree", async () => {
    const id = await makePlayground();
    const r0 = await mkdir(id, "empty/inner/deep"); expect(await r0.clone().text()).toContain("ok"); expect(r0.status).toBe(201);
    const t = await tree(id);
    const paths = t.entries.map((e) => e.path);
    expect(paths).toContain("empty");
    expect(paths).toContain("empty/inner");
    expect(paths).toContain("empty/inner/deep");
    expect(paths.some((p) => p.includes(".gitkeep"))).toBe(false);
    expect(t.entries.find((e) => e.path === "empty/inner/deep")?.type).toBe("dir");
  });

  test("existing folder is idempotent; a file in the way is a 409", async () => {
    const id = await makePlayground();
    await mkdir(id, "d");
    expect((await mkdir(id, "d")).status).toBe(200);
    await put(id, "f.txt");
    expect((await mkdir(id, "f.txt")).status).toBe(409);
    expect((await mkdir(id, "f.txt/sub")).status).toBe(409);
  });

  test("hostile paths are refused and nothing is created outside", async () => {
    const id = await makePlayground();
    for (const p of ["../escape", "a/../../escape", "/etc/evil", ".hidden", "a/.ssh", "a\0b", "", "a//b"])
      expect((await mkdir(id, p)).status, p).toBe(400);
    expect((await mkdir(id, 5)).status).toBe(400);
    expect((await mkdir(id, null)).status).toBe(400);
    expect((await mkdir(id, undefined, "not json")).status).toBe(400);
    expect((await tree(id)).entries.some((e) => e.path.includes("escape") || e.path.includes("evil"))).toBe(false);
  });

  test("unknown workspace is 404", async () => {
    expect((await mkdir("nope", "x")).status).toBe(404);
  });
});
