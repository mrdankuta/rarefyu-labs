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
    process.env.ENABLE_SIGNUP = "1";
    process.env.ADMIN_EMAILS = "boss@example.com";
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

  const post = (path: string, body: unknown, cookie = "") =>
    auth.handler(new Request(`http://localhost:3000/api/auth/${path}`, {
      method: "POST", headers: { "content-type": "application/json", ...origin, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body),
    }));

  test("a plain member cannot create an organization (that would make them an instructor with reach over every workspace)", async () => {
    const up = await post("sign-up/email", { email: "mallory@example.com", password: "correct horse battery", name: "M" });
    expect(up.status).toBe(200);
    const inn = await post("sign-in/email", { email: "mallory@example.com", password: "correct horse battery" });
    const cookie = cookieOf(inn);
    const org = await post("organization/create", { name: "evil", slug: "evil" }, cookie);
    expect(org.status).toBeGreaterThanOrEqual(400);
    expect((await sessionIdentity(new Headers({ cookie })))!.isOwner).toBe(false);
  });

  test("update-user cannot set role or emailVerified, and change-email is off (an allowlisted address cannot be claimed after sign-up)", async () => {
    const inn = await post("sign-in/email", { email: "mallory@example.com", password: "correct horse battery" });
    const cookie = cookieOf(inn);
    expect((await post("update-user", { role: "admin" }, cookie)).status).toBe(400);
    expect((await post("update-user", { emailVerified: true }, cookie)).status).toBe(400);
    expect((await post("change-email", { newEmail: "boss@example.com" }, cookie)).status).toBeGreaterThanOrEqual(400);
    expect(await sessionIdentity(new Headers({ cookie }))).toMatchObject({ role: "user", emailVerified: false, email: "mallory@example.com" });
  });

  test("role changes and revocations apply on the very next request (nothing is cached in the cookie)", async () => {
    const c = new (await import("pg")).Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
    try {
      const cookie = cookieOf(await post("sign-in/email", { email: "mallory@example.com", password: "correct horse battery" }));
      const h = () => new Headers({ cookie });
      await c.query(`UPDATE "user" SET role = 'admin' WHERE email = 'mallory@example.com'`);
      expect((await sessionIdentity(h()))!.role).toBe("admin");
      await c.query(`UPDATE "user" SET role = 'user' WHERE email = 'mallory@example.com'`);
      expect((await sessionIdentity(h()))!.role).toBe("user");
      await post("sign-out", {}, cookie);
      expect(await sessionIdentity(h())).toBeNull();
    } finally {
      await c.end();
    }
  });
});

d("hardening switches (real Postgres)", () => {
  test("mayCreateOrganization: admin role, or a verified allowlisted email, nobody else", async () => {
    process.env.BETTER_AUTH_SECRET = "t".repeat(40);
    process.env.ADMIN_EMAILS = " Boss@Example.com ,*@evil.test";
    const { mayCreateOrganization } = await import("./auth");
    expect(mayCreateOrganization({ role: "admin" })).toBe(true);
    expect(mayCreateOrganization({ role: "user", email: "boss@example.com", emailVerified: true })).toBe(true);
    expect(mayCreateOrganization({ role: "user", email: "boss@example.com", emailVerified: false })).toBe(false);
    expect(mayCreateOrganization({ role: "user", email: "x@evil.test", emailVerified: true })).toBe(false);
    expect(mayCreateOrganization({ role: "user", email: "boss+1@example.com", emailVerified: true })).toBe(false);
  });
});

d("operator create-admin script (real Postgres)", () => {
  test("creates a verified admin who can sign in without open sign-up, and re-running resets the password", async () => {
    const schema = `adm_${Date.now()}`;
    const a = new Pool({ connectionString: url, max: 1 });
    await a.query(`CREATE SCHEMA ${schema}`);
    process.env.POSTGRES_URL = `${url}${url!.includes("?") ? "&" : "?"}options=-c%20search_path%3D${schema}`;
    process.env.BETTER_AUTH_SECRET = "t".repeat(40);
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    delete process.env.ENABLE_SIGNUP;
    try {
      const p = new Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
      await (await import("./migrate")).applyMigrations(p);
      await p.end();
      const { createAdmin } = await import("./create-admin");
      const { auth, sessionIdentity } = await import("./auth?fresh");
      const first = await createAdmin(" Root@Example.com ", "first password 123", undefined, auth);
      expect(first.created).toBe(true);
      expect((await createAdmin("root@example.com", "second password 456", undefined, auth)).created).toBe(false);
      const inn = await auth.handler(new Request("http://localhost:3000/api/auth/sign-in/email", {
        method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ email: "root@example.com", password: "second password 456" }),
      }));
      expect(inn.status).toBe(200);
      const who = await sessionIdentity(new Headers({ cookie: (inn.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).join("; ") }));
      expect(who).toMatchObject({ role: "admin", emailVerified: true });
      await expect(createAdmin("x@example.com", "short", undefined, auth)).rejects.toThrow(/10-128/);
    } finally {
      await a.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
      await a.end();
    }
  });
});

describe("authSecretProblem", () => {
  test("refuses missing, short and placeholder secrets", async () => {
    process.env.BETTER_AUTH_SECRET = "t".repeat(40);
    const { authSecretProblem } = await import("./auth");
    expect(authSecretProblem(undefined)).toMatch(/not set/);
    expect(authSecretProblem("short")).toMatch(/shorter/);
    expect(authSecretProblem("replace-with-32-plus-random-chars-and-more")).toMatch(/placeholder/);
    expect(authSecretProblem("a".repeat(48))).toBeNull();
  });
});
