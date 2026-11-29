<script lang="ts">
  import "../../app.css";
  import { page } from "$app/state";
</script>

<svelte:head><title>{page.status === 403 ? "Not allowed" : page.status === 429 ? "Slow down" : "Unavailable"} · RarefyU Labs</title></svelte:head>
<main class="wrap" data-testid="admin-error">
  <h1 data-testid="admin-error-title">{page.status === 403 ? "Not allowed" : page.status === 429 ? "Too many requests" : "Admin unavailable"}</h1>
  <p>{page.error?.message}</p>
  {#if page.status === 403}
    <p class="muted">You are signed in, but this account is not an administrator. If you should have access, ask the operator.</p>
    <p><button type="button" onclick={async () => { await fetch("/api/auth/sign-out", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); location.href = "/sign-in?next=%2Fadmin"; }}>Sign in as someone else</button> · <a href="/">Back to the labs</a></p>
  {:else if page.status === 429}
    <p class="muted">This is a safety limit on the admin page, not an outage. Nothing is lost: wait the few seconds above and reload (if you were signed in, you still are).</p>
    <p><a href="/admin" data-sveltekit-reload>Reload</a> · <a href="/">Back to the labs</a></p>
  {:else}
    <p><a href="/">Back to the labs</a></p>
  {/if}
</main>

<style>
  .wrap { max-width: 520px; margin: 18vh auto 0; padding: 0 20px; }
  h1 { font-family: var(--display); font-size: 28px; margin: 0 0 10px; }
  .muted { color: var(--muted); }
  a, button { color: var(--link); background: none; border: 0; padding: 0; font: inherit; cursor: pointer; text-decoration: underline; }
</style>
