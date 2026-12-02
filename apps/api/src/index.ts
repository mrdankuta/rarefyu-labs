import { startServer } from "./server";
import { runLifecycle } from "./lifecycle";
import { reconcile } from "./reconcile";
import { driver } from "./drivers";
import { sweepGradeDirs } from "./grading";
import { startDiskReaper } from "./disk-quota";
import { loadSessions, startSessionPersistence } from "./session-store";

import { adminStartupWarning, authStartupWarning } from "./admin";

const port = Number(process.env.API_PORT ?? 3000);

// Opportunistic expiry sweep every 60s (a worker owns this in production).
setInterval(() => {
  void runLifecycle();
}, 60_000);

// Restore live sessions BEFORE the reconciler, or it would destroy their workspaces as orphans.
console.log(`restored ${loadSessions()} session(s)`);
startSessionPersistence();

// Reconcile backend state with the session store on boot and every 5 minutes.
void reconcile({ boot: true }).catch((e) => console.error("reconcile failed", e));
setInterval(() => void reconcile().catch((e) => console.error("reconcile failed", e)), 5 * 60_000);

// Grading-sandbox leftovers (rfy.sandbox containers/volumes, frozen snapshots) from a crash or failed cleanup.
const reapGrading = (minAgeMs: number) => { void driver.reapSandboxes(minAgeMs).catch(() => {}); void sweepGradeDirs(); };
reapGrading(30_000);
setInterval(() => reapGrading(10 * 60_000), 5 * 60_000);
startDiskReaper(); // per-workspace soft quota + host free-disk guard (disk-quota.ts)

const adminWarn = adminStartupWarning();
if (adminWarn) console.warn(adminWarn);
const authWarn = authStartupWarning();
if (authWarn) console.warn(authWarn);

const server = startServer(port);

console.log(`api listening on ${server.hostname}:${server.port}`);
