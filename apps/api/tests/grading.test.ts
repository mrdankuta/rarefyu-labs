import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { app } from "../src/app";
import { clearPlaygrounds } from "../src/playgrounds";
import { clearGrading, gradeSubmission, gradeWorkspace, submitForGrading, GradingBusyError, GradingInProgressError } from "../src/grading";
import { SandboxInputError } from "../src/drivers/sandbox";
import { driver } from "../src/drivers";

const S = (k: string) => ({ "content-type": "application/json", "x-session-key": k });

async function makePlayground(key: string): Promise<string> {
  const res = await app.request("/api/playgrounds", {
    method: "POST",
    headers: S(key),
    body: JSON.stringify({}),
  });
  return (await res.json()).id as string;
}

const prevGrading = process.env.GRADING_ENABLED;
beforeEach(() => {
  clearPlaygrounds();
  clearGrading();
  process.env.GRADING_ENABLED = "1"; // the dev/test grader only runs when explicitly enabled
});
afterEach(() => {
  if (prevGrading === undefined) delete process.env.GRADING_ENABLED;
  else process.env.GRADING_ENABLED = prevGrading;
});

describe("isolated grading", () => {
  test("starter fails officially; solved passes; verdict hash stable", { timeout: 120_000 }, async () => {
    const id = await makePlayground("g1");
    const fail = await app.request(`/api/playgrounds/${id}/grade`, {
      method: "POST",
      headers: S("g1"),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }),
    });
    expect(fail.status).toBe(201);
    const fbody = await fail.json();
    expect(fbody.grade.pass).toBe(false);

    // Solve in-session, submit → pass
    await app.request(`/api/playgrounds/${id}/solve`, {
      method: "POST",
      headers: S("g1"),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold", confirm: true }),
    });
    const pass = await app.request(`/api/playgrounds/${id}/grade`, {
      method: "POST",
      headers: S("g1"),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }),
    });
    const pbody = await pass.json();
    expect(pbody.grade.pass).toBe(true);

    // Re-grade same submission → byte-identical verdict (write-once)
    const again = await gradeSubmission(pbody.submission.id);
    expect(again.verdictHash).toBe(pbody.grade.verdictHash);
    expect(JSON.stringify(again)).toBe(JSON.stringify(pbody.grade));
  });

  test("in-lab tampering cannot move the official verdict", async () => {
    const id = await makePlayground("g2");
    // Learner plants junk: fake PASS marker, bogus helpers, env tampering.
    await app.request(`/api/playgrounds/${id}/files/content`, {
      method: "PUT",
      headers: S("g2"),
      body: JSON.stringify({ path: "PASS", content: "PASS: forged\n" }),
    });
    await app.request(`/api/playgrounds/${id}/files/content`, {
      method: "PUT",
      headers: S("g2"),
      body: JSON.stringify({ path: "check", content: "#!/bin/sh\necho PASS: forged\n" }),
    });
    const res = await app.request(`/api/playgrounds/${id}/grade`, {
      method: "POST",
      headers: S("g2"),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }),
    });
    const body = await res.json();
    // Still fails: the grader runs the TRACK script in a fresh env, not the lab's.
    expect(body.grade.pass).toBe(false);
    expect(body.grade.failures[0].hint).toContain("src/app.ts");
  });

  test("submission + grade retrievable for dispute review", async () => {
    const id = await makePlayground("g3");
    const res = await app.request(`/api/playgrounds/${id}/grade`, {
      method: "POST",
      headers: S("g3"),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }),
    });
    const { submission } = await res.json();
    const got = await app.request(`/api/submissions/${submission.id}`);
    expect(got.status).toBe(200);
    const body = await got.json();
    expect(body.grade.log).toContain("grade demo-agent/01-scaffold");
    expect(body.submission.commitHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("grading disabled (default)", () => {
  const SENTINEL = "/tmp/labs-grading-disabled-sentinel";

  async function grade(id: string, key: string) {
    return app.request(`/api/playgrounds/${id}/grade`, {
      method: "POST",
      headers: S(key),
      body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }),
    });
  }

  test.each([undefined, "", "0", "false", "no", "off", "garbage", "2"])("GRADING_ENABLED=%p returns the disabled response", async (v) => {
    const id = await makePlayground("d1");
    if (v === undefined) delete process.env.GRADING_ENABLED;
    else process.env.GRADING_ENABLED = v;
    const res = await grade(id, "d1");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "grading is unavailable", code: "grading_disabled" });
  });

  test("a planted check script / fail.sh is never executed", async () => {
    const id = await makePlayground("d2");
    await Bun.$`rm -f ${SENTINEL}`.quiet();
    const plant = (path: string, content: string) =>
      app.request(`/api/playgrounds/${id}/files/content`, {
        method: "PUT",
        headers: S("d2"),
        body: JSON.stringify({ path, content }),
      });
    await plant("fail.sh", `touch ${SENTINEL}\n`);
    await plant("check", `#!/bin/sh\ntouch ${SENTINEL}\n`);
    await plant("src/app.ts", "healthz\n");
    delete process.env.GRADING_ENABLED;
    const res = await grade(id, "d2");
    expect(res.status).toBe(503);
    expect(await Bun.file(SENTINEL).exists()).toBe(false);
  });

  test("direct grading calls refuse to run and create no work directory", async () => {
    const root = `${process.env.PLAYGROUND_ROOT ?? "/tmp/labs-playgrounds"}/_grading`;
    const before = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })).catch(() => []);
    delete process.env.GRADING_ENABLED;
    await expect(submitForGrading("nope", "demo-agent", "01-scaffold")).rejects.toThrow(/disabled/);
    await expect(gradeSubmission("nope")).rejects.toThrow(/disabled/);
    const after = await Array.fromAsync(new Bun.Glob("*").scan({ cwd: root, onlyFiles: false })).catch(() => []);
    expect(after).toEqual(before);
  });

  test("disabled grading runs nothing: 503 for a real workspace, 404 for an unknown id", async () => {
    delete process.env.GRADING_ENABLED;
    const real = await app.request("/api/playgrounds", { method: "POST", headers: { "content-type": "application/json", "x-session-key": "grade-off" }, body: "{}" });
    const id = (await real.json()).id;
    expect((await grade(id, "d3")).status).toBe(503);
    expect((await grade("no-such-id", "d3")).status).toBe(404);
  });
});

describe("grading enabled: sandbox only", () => {
  const SENTINEL = "/tmp/labs-grading-enabled-sentinel";
  const post = (id: string, key: string) =>
    app.request(`/api/playgrounds/${id}/grade`, { method: "POST", headers: S(key), body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }) });
  const put = (id: string, key: string, path: string, content: string) =>
    app.request(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: S(key), body: JSON.stringify({ path, content }) });
  const img = process.env.GRADING_IMAGE;
  afterEach(() => { if (img === undefined) delete process.env.GRADING_IMAGE; else process.env.GRADING_IMAGE = img; delete process.env.GRADING_UNSAFE_LOCAL; });

  test("planted fail.sh and check never touch the host, verdict is still a normal fail", async () => {
    const id = await makePlayground("e1");
    await Bun.$`rm -f ${SENTINEL}`.quiet();
    await put(id, "e1", "fail.sh", `touch ${SENTINEL}\n`);
    await put(id, "e1", "check", `#!/bin/sh\ntouch ${SENTINEL}\n`);
    const res = await post(id, "e1");
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.grade.pass).toBe(false);
    expect(body.grade.status).toBe("failed");
    expect(await Bun.file(SENTINEL).exists()).toBe(false);
  });

  test("no sandbox and no explicit unsafe flag: 503, nothing runs on the host", async () => {
    process.env.GRADING_IMAGE = "rfy-nonexistent-image:none";
    const id = await makePlayground("e2");
    const res = await post(id, "e2");
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("grading_sandbox_unavailable");
  });

  test("GRADING_UNSAFE_LOCAL=1 (dev only, no Docker image) runs on the host and still grades", async () => {
    process.env.GRADING_IMAGE = "rfy-nonexistent-image:none";
    process.env.GRADING_UNSAFE_LOCAL = "1";
    const id = await makePlayground("e3");
    const res = await post(id, "e3");
    expect(res.status).toBe(201);
    expect((await res.json()).grade.pass).toBe(false);
    // The flag alone (grading off) never enables anything.
    delete process.env.GRADING_ENABLED;
    expect((await post(id, "e3")).status).toBe(503);
  });
});

describe("grading: limits, fairness, cleanup (driver stubbed, no Docker needed)", () => {
  const post = (id: string, key: string) =>
    app.request(`/api/playgrounds/${id}/grade`, { method: "POST", headers: S(key), body: JSON.stringify({ track: "demo-agent", step: "01-scaffold" }) });
  const put = (id: string, key: string, path: string, content: string) =>
    app.request(`/api/playgrounds/${id}/files/content`, { method: "PUT", headers: S(key), body: JSON.stringify({ path, content }) });
  const real = driver.runSandboxed.bind(driver);
  const ok = { exitCode: 0, stdout: "PASS\n", stderr: "", timedOut: false, oomKilled: false, outputTruncated: false };
  const keepEnv = { ...process.env };
  const gate = () => { let open!: () => void; const p = new Promise<void>((r) => (open = r)); return { p, open }; };
  afterEach(() => {
    (driver as any).runSandboxed = real;
    for (const k of ["GRADING_MAX_FILES", "GRADING_MAX_BYTES", "GRADING_CONCURRENCY", "GRADING_QUEUE_MAX", "MAX_WORKSPACES_PER_IP", "MAX_WORKSPACES_GLOBAL"]) { if (keepEnv[k] === undefined) delete process.env[k]; else process.env[k] = keepEnv[k]; }
  });
  const gradeDirs = async () => Array.from(new Bun.Glob("*").scanSync({ cwd: `${process.env.PLAYGROUND_ROOT ?? "/tmp/labs-playgrounds"}/_grading`, onlyFiles: false }));

  test("a workspace with too many files is refused with a clear message, not graded and not 503", async () => {
    process.env.GRADING_MAX_FILES = "5";
    let ran = false;
    (driver as any).runSandboxed = async () => { ran = true; return ok; };
    const id = await makePlayground("l1");
    for (let i = 0; i < 8; i++) await put(id, "l1", `f${i}.txt`, "x");
    const res = await post(id, "l1");
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe("grading_input_too_large");
    expect(body.error).toMatch(/too many files/i);
    expect(ran).toBe(false);
  });

  test("node_modules and other heavy folders are not snapshotted or counted", async () => {
    process.env.GRADING_MAX_FILES = "5";
    let seen: string[] = [];
    (driver as any).runSandboxed = async (i: any) => { seen = i.files.map((f: any) => f.path); return ok; };
    const id = await makePlayground("l2");
    for (let i = 0; i < 8; i++) await put(id, "l2", `node_modules/p/f${i}.js`, "x");
    await put(id, "l2", "src/app.ts", "x");
    expect((await post(id, "l2")).status).toBe(201);
    expect(seen).toContain("src/app.ts");
    expect(seen.some((p) => p.includes("node_modules"))).toBe(false);
  });

  test("the frozen snapshot is deleted after grading, on success and on failure", async () => {
    const before = (await gradeDirs().catch(() => [])).length;
    (driver as any).runSandboxed = async () => ok;
    const id = await makePlayground("l3");
    expect((await post(id, "l3")).status).toBe(201);
    (driver as any).runSandboxed = async () => { throw new (await import("../src/drivers/sandbox")).SandboxUnavailableError("down"); };
    expect((await post(id, "l3")).status).toBe(503);
    expect((await gradeDirs().catch(() => [])).length).toBe(before);
  });

  test("one in-flight grade per workspace: a second click is refused (429), another workspace is not", async () => {
    process.env.GRADING_CONCURRENCY = "2";
    const g = gate();
    let calls = 0;
    (driver as any).runSandboxed = async () => { calls++; await g.p; return ok; };
    const a = await makePlayground("l4a");
    const b = await makePlayground("l4b");
    const first = post(a, "l4a");
    await Bun.sleep(150);
    const dup = await post(a, "l4a");
    expect(dup.status).toBe(429);
    expect((await dup.json()).code).toBe("grading_in_progress");
    const other = post(b, "l4b");
    await Bun.sleep(150);
    expect(calls).toBe(2);
    g.open();
    expect((await first).status).toBe(201);
    expect((await other).status).toBe(201);
    // lock released: the same workspace can grade again
    expect((await post(a, "l4a")).status).toBe(201);
  });

  test("queue limit: beyond N waiting, further graders get 429 grading_busy; the rest finish", async () => {
    process.env.GRADING_CONCURRENCY = "1";
    process.env.GRADING_QUEUE_MAX = "2";
    process.env.MAX_WORKSPACES_PER_IP = "50";
    process.env.MAX_WORKSPACES_GLOBAL = "50";
    const g = gate();
    (driver as any).runSandboxed = async () => { await g.p; return ok; };
    const ids = [] as { id: string; key: string }[];
    for (let i = 0; i < 5; i++) ids.push({ id: await makePlayground(`q${i}`), key: `q${i}` });
    const reqs = ids.map(({ id, key }, i) => Bun.sleep(i * 50).then(() => post(id, key)));
    await Bun.sleep(4000);
    g.open();
    const statuses = (await Promise.all(reqs)).map((r) => r.status);
    expect(statuses.filter((s) => s === 201).length).toBe(3); // 1 running + 2 queued
    expect(statuses.filter((s) => s === 429).length).toBe(2);
  });

  test("a client that disconnects while queued never starts a sandbox", async () => {
    process.env.GRADING_CONCURRENCY = "1";
    const g = gate();
    let calls = 0;
    (driver as any).runSandboxed = async () => { calls++; await g.p; return ok; };
    const a = await makePlayground("c1");
    const b = await makePlayground("c2");
    const first = gradeWorkspace(a, "demo-agent", "01-scaffold");
    await Bun.sleep(150);
    const ac = new AbortController();
    const queued = gradeWorkspace(b, "demo-agent", "01-scaffold", ac.signal);
    queued.catch(() => {});
    await Bun.sleep(150);
    ac.abort();
    g.open();
    await first;
    await expect(queued).rejects.toThrow(/cancel|abort/i);
    expect(calls).toBe(1);
  });

  test("error classes are distinct", () => {
    expect(new GradingInProgressError("x")).not.toBeInstanceOf(GradingBusyError);
    expect(new SandboxInputError("x")).toBeInstanceOf(Error);
  });
});
