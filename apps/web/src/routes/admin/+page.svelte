<script lang="ts">
  import "../../app.css";
  let { data } = $props();
  async function signOut() {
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
  <!-- #73 host overview bar plugs in here -->
  <section id="admin-overview" data-testid="admin-overview"></section>
  <!-- #72 workspace table plugs in here -->
  <section id="admin-workspaces" data-testid="admin-workspaces">
    <p class="muted">Workspaces will appear here.</p>
  </section>
</main>

<style>
  .bar { display: flex; align-items: center; justify-content: space-between; padding: 14px 24px; border-bottom: 1px solid var(--border); background: var(--surface); }
  h1 { font-family: var(--display); font-size: 20px; margin: 0; }
  .who { display: flex; gap: 14px; align-items: center; font-size: 14px; color: var(--muted); }
  button { color: var(--link); background: none; border: 1px solid var(--border); border-radius: 6px; padding: 5px 12px; font: inherit; cursor: pointer; }
  main { padding: 24px; }
  .muted { color: var(--muted); }
</style>
