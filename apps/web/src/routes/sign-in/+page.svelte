<script lang="ts">
  import "../../app.css";
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { safeNext } from "$lib/admin-gate";

  let mode = $state<"in" | "up">("in");
  let name = $state("");
  let email = $state("");
  let password = $state("");
  let busy = $state(false);
  let msg = $state("");
  let signupOpen = $state(false);
  onMount(() => {
    fetch("/api/config").then((r) => r.json()).then((c) => (signupOpen = c?.signupOpen === true)).catch(() => {});
  });

  async function submit(e: Event) {
    e.preventDefault();
    busy = true;
    msg = "";
    try {
      const res = await fetch(mode === "in" ? "/api/auth/sign-in/email" : "/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(mode === "in" ? { email, password } : { email, password, name: name.trim() || email.split("@")[0] }),
      });
      if (res.ok) {
        // Full navigation so the server-side gate of the next page sees the new cookie.
        location.href = safeNext(page.url.searchParams.get("next"));
        return;
      }
      const body = await res.json().catch(() => ({}));
      msg = res.status === 429 ? "Too many attempts. Wait a minute and try again." : res.status === 401 ? "Wrong email or password." : body.code === "EMAIL_PASSWORD_SIGN_UP_DISABLED" ? "Account sign-up is closed. Ask an administrator for an account." : (body.message ?? body.error ?? "Could not sign in.");
    } catch {
      msg = "Could not reach the server.";
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head><title>{mode === "in" ? "Sign in" : "Create account"} · RarefyU Labs</title></svelte:head>
<main class="wrap">
  <a class="back" href="/">← RarefyU Labs</a>
  <h1 data-testid="signin-title">{mode === "in" ? "Sign in" : "Create account"}</h1>
  <p class="muted">For instructors and administrators. Students use their class code and do not need an account.</p>
  <form onsubmit={submit}>
    {#if mode === "up"}
      <label>Name <input name="name" autocomplete="name" bind:value={name} data-testid="signin-name" /></label>
    {/if}
    <label>Email <input name="email" type="email" autocomplete="email" required bind:value={email} data-testid="signin-email" /></label>
    <label>Password <input name="password" type="password" autocomplete={mode === "in" ? "current-password" : "new-password"} minlength="10" required bind:value={password} data-testid="signin-password" /></label>
    <button type="submit" disabled={busy} data-testid="signin-submit">{mode === "in" ? "Sign in" : "Create account"}</button>
    {#if msg}<p class="err" role="alert" data-testid="signin-error">{msg}</p>{/if}
  </form>
  {#if signupOpen || mode === "up"}<p class="muted">
    {#if mode === "in"}No account? <button type="button" class="link" onclick={() => (mode = "up")} data-testid="signin-toggle">Create one</button>{:else}Have an account? <button type="button" class="link" onclick={() => (mode = "in")} data-testid="signin-toggle">Sign in</button>{/if}
  </p>{/if}
</main>

<style>
  .wrap { max-width: 400px; margin: 12vh auto 0; padding: 0 20px; }
  h1 { font-family: var(--display); font-size: 28px; margin: 12px 0 6px; }
  .muted { color: var(--muted); font-size: 14px; }
  .back { color: var(--link); font-size: 13px; text-decoration: none; }
  form { display: grid; gap: 14px; margin: 18px 0; }
  label { display: grid; gap: 6px; font-size: 13px; color: var(--muted); }
  input { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 9px 12px; font: inherit; }
  button[type="submit"] { background: var(--accent); color: var(--accent-ink); border: 0; border-radius: 8px; padding: 10px; font-weight: 600; cursor: pointer; }
  button[disabled] { opacity: .6; }
  .link { background: none; border: 0; color: var(--link); cursor: pointer; padding: 0; font: inherit; text-decoration: underline; }
  .err { color: var(--danger); margin: 0; font-size: 14px; }
</style>
