import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";

/**
 * Applies packages/auth/migrations/*.sql in filename order. The files are idempotent and additive (IF NOT EXISTS only),
 * so no bookkeeping table is needed: running it twice is harmless. One transaction per file, under an advisory lock so two
 * concurrent runs (two operators, a retry) cannot interleave. Returns the file names applied.
 *   POSTGRES_URL=... bun packages/auth/src/migrate.ts
 */
const DIR = join(import.meta.dir, "..", "migrations");
const LOCK = 7_071_071; // arbitrary constant: "ticket #71"

/** Longest a migration waits for a table lock before giving up (the app keeps serving; rerun when quiet). */
const LOCK_TIMEOUT_MS = 10_000;

export async function applyMigrations(pool: Pool, dir = DIR, opts: { lockTimeoutMs?: number } = {}): Promise<string[]> {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK]);
    for (const f of files) {
      await client.query("BEGIN");
      try {
        // ALTER TABLE needs a brief exclusive lock. Never queue behind a long transaction while blocking every query
        // behind us: fail fast with a clear message instead.
        await client.query(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(opts.lockTimeoutMs ?? LOCK_TIMEOUT_MS))}`);
        await client.query(readFileSync(join(dir, f), "utf8"));
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
    return files;
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK]).catch(() => {});
    client.release();
  }
}

if (import.meta.main) {
  if (!process.env.POSTGRES_URL) {
    console.error("POSTGRES_URL is not set");
    process.exit(2);
  }
  const pool = new Pool({ connectionString: process.env.POSTGRES_URL, max: 1 });
  try {
    for (const f of await applyMigrations(pool)) console.log(`applied ${f}`);
    console.log("auth schema is up to date");
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
