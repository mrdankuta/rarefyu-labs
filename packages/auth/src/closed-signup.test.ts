import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";

/** Sign-up is closed by default (ENABLE_SIGNUP unset): anyone on the internet must not be able to mint accounts. */
const url = process.env.TEST_POSTGRES_URL;
const d = url ? describe : describe.skip;

d("sign-up is closed unless ENABLE_SIGNUP=1 (real Postgres)", () => {
  const schema = `cls_${Date.now()}`;
  let admin: Pool;
  beforeAll(async () => {
    admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    process.env.POSTGRES_URL = `${url}${url!.includes("?") ? "&" : "?"}options=-c%20search_path%3D${schema}`;
    process.env.BETTER_AUTH_SECRET = "t".repeat(40);
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    delete process.env.ENABLE_SIGNUP;
    const p = new Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
    await (await import("./migrate")).applyMigrations(p);
    await p.end();
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end();
  });

  test("sign-up is refused and creates no user", async () => {
    const { auth } = await import("./auth?closed");
    const res = await auth.handler(new Request("http://localhost:3000/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ email: "x@example.com", password: "correct horse battery", name: "X" }),
    }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    const n = await admin.query(`SELECT count(*)::int AS n FROM ${schema}."user"`);
    expect(n.rows[0].n).toBe(0);
  });
});
