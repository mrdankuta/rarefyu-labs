import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { applyMigrations } from "./migrate";

/**
 * Needs a real Postgres: TEST_POSTGRES_URL=postgres://user:pw@127.0.0.1:55432/db (a throwaway database; the test
 * creates and drops its own schema). Skipped when unset so `bun test` stays dependency-free.
 */
const url = process.env.TEST_POSTGRES_URL;
const d = url ? describe : describe.skip;

d("auth migrations (real Postgres)", () => {
  const schema = `mig_${Date.now()}`;
  let pool: Pool;
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 2, options: `-c search_path=${schema}` });
    const admin = new Pool({ connectionString: url, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await pool.end();
  });

  test("creates every table and column better-auth and the app need, and is idempotent", async () => {
    const first = await applyMigrations(pool);
    expect(first.length).toBeGreaterThan(0);
    await applyMigrations(pool); // second run: no error, no change
    const cols = await q(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1`, [schema]);
    const has = (t: string, c: string) => cols.rows.some((r) => r.table_name === t && r.column_name === c);
    for (const [t, c] of [
      ["user", "email_verified"], ["user", "role"], ["user", "updated_at"], ["session", "token"], ["session", "active_organization_id"],
      ["account", "password"], ["verification", "identifier"], ["organization", "metadata"], ["invitation", "created_at"], ["member", "role"],
      ["guided_session", "track"], ["attempt", "step"], ["progress", "passed_at"],
    ]) expect(has(t!, c!)).toBe(true);
  });

  test("is additive on a database made by the OLD schema: rows survive, columns are added", async () => {
    const old = `old_${Date.now()}`;
    await q(`CREATE SCHEMA ${old}`);
    const p2 = new Pool({ connectionString: url, max: 1, options: `-c search_path=${old}` });
    try {
      await p2.query(`CREATE TABLE "user" (id text PRIMARY KEY, email text NOT NULL UNIQUE, name text, created_at timestamp NOT NULL DEFAULT now())`);
      await p2.query(`CREATE TABLE session (id text PRIMARY KEY, user_id text NOT NULL REFERENCES "user"(id), expires_at timestamp NOT NULL)`);
      await p2.query(`INSERT INTO "user"(id, email) VALUES ('u1', 'old@x.co')`);
      await p2.query(`INSERT INTO session(id, user_id, expires_at) VALUES ('s1', 'u1', now())`);
      await applyMigrations(p2);
      await applyMigrations(p2);
      const u = await p2.query(`SELECT email, email_verified, role FROM "user"`);
      expect(u.rows).toEqual([{ email: "old@x.co", email_verified: false, role: "user" }]);
      expect((await p2.query(`SELECT count(*)::int AS n FROM session`)).rows[0].n).toBe(1);
    } finally {
      await p2.end();
      await q(`DROP SCHEMA ${old} CASCADE`);
    }
  });

  test("two concurrent runs (two operators, a retry) both succeed and leave one consistent schema", async () => {
    const sch = `conc_${Date.now()}`;
    await q(`CREATE SCHEMA ${sch}`);
    const a = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    const b = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    try {
      const [ra, rb] = await Promise.all([applyMigrations(a), applyMigrations(b)]);
      expect(ra).toEqual(rb);
      expect((await a.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = $1`, [sch])).rows[0].n).toBe(10);
    } finally {
      await a.end(); await b.end();
      await q(`DROP SCHEMA ${sch} CASCADE`);
    }
  });

  test("a failing file rolls back completely (no half-made tables) and names the file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "mig-"));
    const sch = `fail_${Date.now()}`;
    await q(`CREATE SCHEMA ${sch}`);
    const p = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    try {
      writeFileSync(join(dir, "0001_bad.sql"), `CREATE TABLE IF NOT EXISTS half (id text);\nSELECT 1/0;`);
      await expect(applyMigrations(p, dir)).rejects.toThrow(/0001_bad\.sql/);
      expect((await p.query(`SELECT to_regclass('half') AS t`)).rows[0].t).toBeNull();
    } finally {
      await p.end();
      rmSync(dir, { recursive: true, force: true });
      await q(`DROP SCHEMA ${sch} CASCADE`);
    }
  });

  test("a table another transaction holds locked fails fast (lock_timeout) instead of blocking the live app", async () => {
    const sch = `lock_${Date.now()}`;
    await q(`CREATE SCHEMA ${sch}`);
    const setup = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    const holder = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    const p = new Pool({ connectionString: url, max: 1, options: `-c search_path=${sch}` });
    const c = await holder.connect();
    try {
      await applyMigrations(setup);
      await c.query("BEGIN");
      await c.query(`LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE`);
      const t0 = Date.now();
      await expect(applyMigrations(p, undefined, { lockTimeoutMs: 400 })).rejects.toThrow(/lock timeout|0001_auth_and_guided\.sql/);
      expect(Date.now() - t0).toBeLessThan(5000);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
      await setup.end(); await holder.end(); await p.end();
      await q(`DROP SCHEMA ${sch} CASCADE`);
    }
  });
});
