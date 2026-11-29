import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Pool } from "pg";

/**
 * End to end against a real Postgres (TEST_POSTGRES_URL, skipped when unset): the migration, then better-auth sign-up,
 * sign-in, session lookup, and the fields the admin guard reads. Uses a private schema, dropped afterwards.
 */
const url = process.env.TEST_POSTGRES_URL;
const d = url ? describe : describe.skip;

d("better-auth on a migrated database (real Postgres)", () => {
  const schema = `idn_${Date.now()}`;
  let admin: Pool;
  let auth: typeof import("./auth").auth;
  let sessionIdentity: typeof import("./auth").sessionIdentity;
  beforeAll(async () => {
    admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const sep = url!.includes("?") ? "&" : "?";
    process.env.POSTGRES_URL = `${url}${sep}options=-c%20search_path%3D${schema}`;
    process.env.BETTER_AUTH_SECRET = "t".repeat(40);
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    const { Pool: P } = await import("pg");
    const p = new P({ connectionString: process.env.POSTGRES_URL, max: 1 });
    const { applyMigrations } = await import("./migrate");
    await applyMigrations(p);
    await p.end();
    ({ auth, sessionIdentity } = await import("./auth"));
  });
  afterAll(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end();
  });

  const cookieOf = (res: Response) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ");
  const origin = { origin: "http://localhost:3000" };

  test("sign-up, sign-in and session lookup work; role defaults to user and cannot be self-assigned; email starts unverified", async () => {
    const up = await auth.handler(new Request("http://localhost:3000/api/auth/sign-up/email", {
      method: "POST", headers: { "content-type": "application/json", ...origin },
      body: JSON.stringify({ email: "Alice@Example.com", password: "correct horse battery", name: "Alice", role: "admin", emailVerified: true }),
    }));
    expect(up.status).toBe(200);
    const bad = await auth.handler(new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST", headers: { "content-type": "application/json", ...origin },
      body: JSON.stringify({ email: "alice@example.com", password: "wrong password!!" }),
    }));
    expect(bad.status).toBe(401);
    const inn = await auth.handler(new Request("http://localhost:3000/api/auth/sign-in/email", {
      method: "POST", headers: { "content-type": "application/json", ...origin },
      body: JSON.stringify({ email: "alice@example.com", password: "correct horse battery" }),
    }));
    expect(inn.status).toBe(200);
    const who = await sessionIdentity(new Headers({ cookie: cookieOf(inn) }));
    expect(who).toMatchObject({ email: "alice@example.com", emailVerified: false, role: "user", isOwner: false });
    expect(await sessionIdentity(new Headers())).toBeNull();
    expect(await sessionIdentity(new Headers({ cookie: "better-auth.session_token=garbage" }))).toBeNull();
  });

  test("an operator can set role and verify the email in SQL, and the identity follows; org owners are flagged", async () => {
    const c = new (await import("pg")).Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
    try {
      await c.query(`UPDATE "user" SET role = 'admin', email_verified = true WHERE email = 'alice@example.com'`);
      const inn = await auth.handler(new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST", headers: { "content-type": "application/json", ...origin },
        body: JSON.stringify({ email: "alice@example.com", password: "correct horse battery" }),
      }));
      const h = new Headers({ cookie: cookieOf(inn) });
      expect(await sessionIdentity(h)).toMatchObject({ role: "admin", emailVerified: true, isOwner: false });
      const id = (await sessionIdentity(h))!.id;
      await c.query(`INSERT INTO organization(id, name) VALUES ('o1', 'Cohort')`);
      await c.query(`INSERT INTO member(id, organization_id, user_id, role) VALUES ('m1', 'o1', $1, 'owner')`, [id]);
      expect((await sessionIdentity(h))!.isOwner).toBe(true);
    } finally {
      await c.end();
    }
  });
});
