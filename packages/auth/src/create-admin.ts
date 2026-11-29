/**
 * Operator script: create (or promote and reset the password of) an admin account without opening public sign-up.
 *   POSTGRES_URL=... BETTER_AUTH_SECRET=... ADMIN_PASSWORD='...' bun packages/auth/src/create-admin.ts you@example.com ["Display Name"]
 * The password comes from ADMIN_PASSWORD (never argv, so it stays out of the process list and shell history of other users).
 * The account gets role=admin and a verified email: the operator running this IS the vouching step.
 */
export async function createAdmin(email: string, password: string, name?: string, instance?: typeof import("./auth").auth): Promise<{ id: string; created: boolean }> {
  const auth = instance ?? (await import("./auth")).auth;
  const ctx = await auth.$context;
  if (password.length < 10 || password.length > 128) throw new Error("password must be 10-128 characters");
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+$/.test(e)) throw new Error("not an email address");
  const hash = await ctx.password.hash(password);
  const found = await ctx.internalAdapter.findUserByEmail(e);
  if (found) {
    await ctx.internalAdapter.updateUser(found.user.id, { role: "admin", emailVerified: true });
    await ctx.internalAdapter.updatePassword(found.user.id, hash);
    return { id: found.user.id, created: false };
  }
  const user = await (ctx.internalAdapter.createUser as (u: Record<string, unknown>) => Promise<{ id: string }>)({ email: e, name: name?.trim() || e.split("@")[0]!, emailVerified: true, role: "admin" });
  await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: "credential", accountId: user.id, password: hash });
  return { id: user.id, created: true };
}

if (import.meta.main) {
  const [email, name] = process.argv.slice(2);
  const password = process.env.ADMIN_PASSWORD ?? "";
  if (!process.env.POSTGRES_URL || !email || !password) {
    console.error("usage: POSTGRES_URL=... BETTER_AUTH_SECRET=... ADMIN_PASSWORD=... bun packages/auth/src/create-admin.ts <email> [name]");
    process.exit(2);
  }
  try {
    const r = await createAdmin(email, password, name);
    console.log(`${r.created ? "created" : "updated"} admin ${email.trim().toLowerCase()}`);
    process.exit(0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
