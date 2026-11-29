/**
 * Guided-session claims (issue #3). Auth resolution + quota accounting.
 * Production: Better-Auth session cookie → user. Tests: header stub, ONLY when NODE_ENV=test.
 */

import { headersFrom, identityOf } from "./admin-guard";

export interface GuidedRecord {
  id: string;
  userId: string;
  organizationId?: string;
  track: string;
  status: "active" | "destroyed";
  createdAt: string;
}

const guided = new Map<string, GuidedRecord>();

export function clearGuided() {
  guided.clear();
}

/** Live guided sessions across all users (each holds a workspace container, so they count toward the global cap). */
export function countGuided(): number {
  return [...guided.values()].filter((g) => g.status === "active").length;
}

export function listGuided(userId: string): GuidedRecord[] {
  return [...guided.values()].filter((g) => g.userId === userId && g.status === "active");
}

export function countGuidedToday(userId: string, now = Date.now()): number {
  const dayAgo = now - 24 * 3600_000;
  return [...guided.values()].filter(
    (g) => g.userId === userId && Date.parse(g.createdAt) >= dayAgo,
  ).length;
}

export function createGuidedRec(opts: {
  userId: string;
  organizationId?: string;
  track: string;
}): GuidedRecord {
  const rec: GuidedRecord = {
    id: crypto.randomUUID(),
    userId: opts.userId,
    organizationId: opts.organizationId,
    track: opts.track,
    status: "active",
    createdAt: new Date().toISOString(),
  };
  guided.set(rec.id, rec);
  return rec;
}

export function destroyGuided(id: string, userId: string): boolean {
  const rec = guided.get(id);
  if (!rec || rec.userId !== userId) return false;
  rec.status = "destroyed";
  return true;
}

export function getGuided(id: string) {
  return guided.get(id);
}

/**
 * Resolve the caller's user id from the Better-Auth session cookie (what the web app's sign-in sets). The test stub
 * (header x-test-user) is honoured ONLY under NODE_ENV=test (admin-guard.ts), so it can never slip into production.
 */
export async function resolveUser(
  c: { req: { header: (h: string) => string | undefined } },
): Promise<string | null> {
  return (await identityOf(headersFrom((n) => c.req.header(n))))?.id ?? null;
}
