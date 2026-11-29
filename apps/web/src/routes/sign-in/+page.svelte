<script lang="ts">
  import "../../app.css";
  import { onMount } from "svelte";
  import { enhance } from "$app/forms";
  import { page } from "$app/state";
  import { safeNext } from "$lib/admin-gate";
  let { form }: { form?: { message?: string; email?: string; mode?: "in" | "up"; next?: string } | null } = $props();

  let mode = $state<"in" | "up">(form?.mode === "up" ? "up" : "in");
  let name = $state("");
  let email = $state(form?.email ?? "");
  let password = $state("");
  let busy = $state(false);
  let msg = $state(form?.message ?? "");
  let signupOpen = $state(false);
  onMount(() => {
    fetch("/api/config").then((r) => r.json()).then((c) => (signupOpen = c?.signupOpen === true)).catch(() => {});
  });

  // Progressive enhancement: with JS the form posts in the background and errors render in place; without it (or before
  // hydration) the browser does a normal POST to this page's server action. Either way no credential is ever in a URL.
  const enhanced = () => {
    busy = true;
    msg = "";
    return async ({ result }: { result: { type: string; location?: string; data?: { message?: string } } }) => {
      busy = false;
      // Full navigation so the next page's server-side gate sees the new cookie.
      if (result.type === "redirect" && result.location) { location.href = result.location; return; }
      msg = result.data?.message ?? "Could not sign in.";
      password = "";
    };
  };
</script>

<svelte:head>
  <!-- Caddy sends Referrer-Policy: no-referrer, under which a plain (no-JS) form POST carries "Origin: null" and the CSRF check
       rightly refuses it. same-origin still sends no referrer anywhere else; it lets this page's own form say who it is. -->
  <meta name="referrer" content="same-origin" />
  <title>{mode === "in" ? "Sign in" : "Create account"} · RarefyU Labs</title>
</svelte:head>
<main class="wrap">
  <a class="back" href="/">← RarefyU Labs</a>
  <h1 data-testid="signin-title">{mode === "in" ? "Sign in" : "Create account"}</h1>
  <p class="muted">For instructors and administrators. Students use their class code and do not need an account.</p>
  <form method="POST" action="/sign-in" use:enhance={enhanced}>
    <input type="hidden" name="mode" value={mode} />
    <input type="hidden" name="next" value={safeNext(form?.next ?? page.url.searchParams.get("next"))} />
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
