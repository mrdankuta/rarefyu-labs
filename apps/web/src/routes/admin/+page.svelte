<script lang="ts">
  import "../../app.css";
  import HostOverview from "$lib/components/HostOverview.svelte";
  import WorkspaceTable from "$lib/components/WorkspaceTable.svelte";
  import AuditLog from "$lib/components/AuditLog.svelte";
  import AdminActions from "$lib/components/AdminActions.svelte";
  import SeatsPanel from "$lib/components/SeatsPanel.svelte";
  let { data } = $props();
  async function signOut() {
    window.dispatchEvent(new Event("admin:signing-out")); // quiet the pollers: a 401 mid-sign-out must not redirect first
    await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    location.href = "/sign-in";
  }
</script>

<svelte:head><title>Admin · RarefyU Labs</title></svelte:head>
<header class="bar">
  <h1 data-testid="admin-heading">Admin</h1>
  <div class="who">
    <span data-testid="admin-identity">{data.me.email}</span>
    <button type="button" onclick={signOut} data-testid="admin-signout">Sign out</button>
  </div>
</header>
<main>
  <!-- #73 host overview bar -->
  <HostOverview />
  <AdminActions />
  <section id="admin-seats" aria-label="Class seats">
    <SeatsPanel />
  </section>
  <section id="admin-workspaces" data-testid="admin-workspaces">
    <WorkspaceTable />
  </section>
  <section id="admin-audit" class="audit-section" aria-label="Audit log">
    <AuditLog />
  </section>
</main>

<style>
  .bar { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; border-bottom: 1px solid var(--border); background: var(--surface); }
  h1 { font-family: var(--display); font-size: 20px; margin: 0; }
  .who { display: flex; gap: 14px; align-items: center; font-size: 14px; color: var(--muted); }
  .who button { color: var(--link); background: none; border: 1px solid var(--border); border-radius: 6px; padding: 5px 12px; font: inherit; cursor: pointer; }
  main { padding: 24px; }
  .audit-section { margin-top: 24px; }
</style>
