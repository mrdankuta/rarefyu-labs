/**
 * Readiness probe for a port inside a workspace. The target is a student-controlled server, so the probe must never
 * be steered by it: redirects are NOT followed (`redirect: "manual"`), otherwise a student could point the API host at
 * internal addresses. Policy: any answer below 500, including a 3xx, means "something is serving" (ready); the
 * Location target is never requested. Connection errors, timeouts and 5xx are "not ready".
 */
export async function portServing(host: string, port: number, timeoutMs = 2000): Promise<boolean> {
  try {
    const r = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
    void r.body?.cancel().catch(() => {});
    return r.status < 500;
  } catch {
    return false;
  }
}
