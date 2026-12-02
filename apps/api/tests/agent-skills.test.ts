import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { driver } from "../src/drivers";
import {
  BUILTIN_COMMANDS,
  mergeCommands,
  parseSkillFrontmatter,
  parseUpstreamCommands,
  scanSkillsDir,
} from "../src/agent-skills";

const STUB = new URL("./fixtures/fake-opencode.ts", import.meta.url).pathname;

describe("agent-skills parsing & merging (#90)", () => {
  test("parseSkillFrontmatter handles single-line, quoted, and block scalar descriptions", () => {
    const simple = `---\nname: tdd\ndescription: "Test-driven development loop"\n---\n# Body`;
    expect(parseSkillFrontmatter(simple, "fallback")).toEqual({
      name: "tdd",
      description: "Test-driven development loop",
    });

    const folded = [
      "---",
      "name: write-a-skill",
      "description: >-",
      "  Create new agent skills with proper structure",
      "  and progressive disclosure.",
      "---",
      "",
    ].join("\n");
    expect(parseSkillFrontmatter(folded, "fallback")).toEqual({
      name: "write-a-skill",
      description: "Create new agent skills with proper structure and progressive disclosure.",
    });

    const noFrontmatter = "# Just markdown";
    expect(parseSkillFrontmatter(noFrontmatter, "my-skill")).toEqual({
      name: "my-skill",
      description: "",
    });

    expect(parseSkillFrontmatter("---\nname: ../evil\ndescription: bad\n---", "../evil")).toBeNull();
  });

  test("scanSkillsDir reads SKILL.md files safely and ignores dotfiles/non-dirs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rfy-skills-"));
    try {
      mkdirSync(join(dir, "tdd"));
      writeFileSync(join(dir, "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Red green refactor\n---\n");
      mkdirSync(join(dir, ".hidden"));
      writeFileSync(join(dir, ".hidden", "SKILL.md"), "---\nname: hidden\ndescription: nope\n---\n");
      writeFileSync(join(dir, "README.md"), "not a dir");

      const skills = await scanSkillsDir(dir);
      expect(skills).toEqual([{ name: "tdd", description: "Red green refactor", source: "skill" }]);
      expect(await scanSkillsDir(join(dir, "missing"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("mergeCommands deduplicates with precedence command > skill > builtin", () => {
    const upstream = parseUpstreamCommands({
      data: [
        { name: "/compact", description: "Upstream compact" },
        { name: "custom", description: "Custom upstream cmd" },
      ],
    });
    const skills = [
      { name: "tdd", description: "Test-driven development", source: "skill" as const },
      { name: "review", description: "Skill review", source: "skill" as const },
    ];
    const merged = mergeCommands(upstream, skills, BUILTIN_COMMANDS);
    const byName = new Map(merged.map((c) => [c.name, c]));

    expect(byName.get("compact")).toEqual({ name: "compact", description: "Upstream compact", source: "command" });
    expect(byName.get("review")).toEqual({ name: "review", description: "Skill review", source: "skill" });
    expect(byName.get("tdd")).toEqual({ name: "tdd", description: "Test-driven development", source: "skill" });
    expect(byName.get("new")).toEqual({ name: "new", description: "Start a new conversation", source: "builtin" });
    expect(byName.get("custom")).toEqual({ name: "custom", description: "Custom upstream cmd", source: "command" });
  });
});

describe("GET /api/playgrounds/:id/agent/commands (#90)", () => {
  let id = "";
  let cookie = "";
  let skillsDir = "";
  const prevSkillsEnv = process.env.LAB_SKILLS_DIR;

  beforeAll(async () => {
    skillsDir = mkdtempSync(join(tmpdir(), "rfy-lab-skills-"));
    mkdirSync(join(skillsDir, "tdd"));
    writeFileSync(join(skillsDir, "tdd", "SKILL.md"), "---\nname: tdd\ndescription: Test-driven development\n---\n");
    process.env.LAB_SKILLS_DIR = skillsDir;
    if (driver.backend === "local") {
      process.env.ENFORCE_OWNERSHIP = "1";
      (driver as unknown as { opencode: string[] }).opencode = [STUB];
    }
  });

  afterAll(async () => {
    process.env.ENFORCE_OWNERSHIP = "0";
    if (prevSkillsEnv === undefined) delete process.env.LAB_SKILLS_DIR;
    else process.env.LAB_SKILLS_DIR = prevSkillsEnv;
    if (id) {
      await app.request(`/api/playgrounds/${id}`, { method: "DELETE", headers: { cookie } });
      await driver.destroy(id).catch(() => {});
    }
    rmSync(skillsDir, { recursive: true, force: true });
  });

  test("returns merged upstream commands, installed skills, and builtins; enforces auth & directory clamping", async () => {
    if (driver.backend !== "local") return;
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const res = await app.request("/api/playgrounds", {
      method: "POST",
      headers: { "content-type": "application/json", "x-real-client-ip": ip },
      body: "{}",
    });
    expect(res.status).toBe(201);
    id = (await res.json()).id;
    cookie = `rfy_sid=${/rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")![1]}`;

    // Ownership enforced
    expect((await app.request(`/api/playgrounds/${id}/agent/commands`)).status).toBe(403);

    // Start fake opencode
    const startRes = await app.request(`/api/playgrounds/${id}/agent`, { method: "POST", headers: { cookie } });
    expect(startRes.status).toBe(200);

    // Traversal rejected
    expect(
      (await app.request(`/api/playgrounds/${id}/agent/commands?directory=${encodeURIComponent("../etc")}`, { headers: { cookie } })).status,
    ).toBe(400);

    const cmdRes = await app.request(`/api/playgrounds/${id}/agent/commands`, { headers: { cookie } });
    expect(cmdRes.status).toBe(200);
    const body = (await cmdRes.json()) as { commands: { name: string; description: string; source: string }[] };
    const byName = new Map(body.commands.map((c) => [c.name, c]));

    expect(byName.get("tdd")).toEqual({ name: "tdd", description: "Test-driven development", source: "skill" });
    expect(byName.get("compact")).toEqual({ name: "compact", description: "Compact conversation history", source: "command" });
    expect(byName.get("new")?.source).toBe("builtin");
  });
});
