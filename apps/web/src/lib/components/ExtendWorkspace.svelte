<script lang="ts" module>
  let instances = 0; // the row and the drawer both render one per workspace: DOM ids must stay unique for label/aria wiring
</script>

<script lang="ts">
  import { EXTEND_DEFAULT, EXTEND_MAX, EXTEND_MIN, EXTEND_QUICK, expiryLabel, extendWorkspace, parseMinutes } from "$lib/admin-controls";
  import { notifyAdminChanged } from "$lib/admin-actions";

  // Extend action (#77): the row button of the table now, the detail drawer (#75) later. Same shape as DestroyWorkspace:
  // a native <dialog> (focus trap, ESC, focus returns to the button), the call, no optimistic edits: on success it announces
  // the change so the table, overview and audit panel refetch, and shows the new expiry (and whether the seat clamped it).
  let { id, owner = "", ondone }: { id: string; owner?: string; ondone?: (expiresAt: string) => void } = $props();

  let dlg: HTMLDialogElement | undefined = $state();
  let input: HTMLInputElement | undefined = $state();
  let raw = $state(String(EXTEND_DEFAULT));
  let touched = $state(false);
  let busy = $state(false);
  let error = $state<string | null>(null);
  let signedOut = $state(false);
  let done = $state<{ expiresAt: string; clamped: boolean } | null>(null);
  const short = $derived(id.slice(0, 8));
  const uid = `${id.slice(0, 8)}-${++instances}`;
  const parsed = $derived(parseMinutes(raw));
  const fieldError = $derived(touched && !parsed.ok ? parsed.message : null);

  function open() {
    error = null; signedOut = false; done = null; touched = false; raw = String(EXTEND_DEFAULT);
    dlg?.showModal();
    input?.select();
  }
  function cancel() { if (!busy) dlg?.close(); }
  function quick(n: number) { raw = String(n); touched = true; input?.focus(); }
  async function submit(e: Event) {
    e.preventDefault();
    if (busy) return;
    touched = true;
    if (!parsed.ok) { input?.focus(); return; }
    busy = true; error = null;
    const r = await extendWorkspace(id, parsed.minutes);
    busy = false;
    if (r.ok) {
      done = { expiresAt: r.expiresAt, clamped: r.clamped };
      notifyAdminChanged();
      ondone?.(r.expiresAt);
      return;
    }
    error = r.message;
    if (r.kind === "signin") signedOut = true;
  }
</script>

<button type="button" class="extend" onclick={open} aria-label={`Extend workspace ${id}`} aria-haspopup="dialog" data-testid="admin-ws-extend">Extend</button>

<dialog bind:this={dlg} aria-labelledby={`ex-t-${uid}`} onclose={() => { error = null; signedOut = false; }} oncancel={(e) => { if (busy) e.preventDefault(); }} data-testid="admin-extend-dialog">
  <form onsubmit={submit} novalidate>
    <h3 id={`ex-t-${uid}`}>Extend workspace {short}</h3>
    <p class="sub">{#if owner}Owned by <strong>{owner}</strong>. {/if}Adds time to its expiry. Recorded in the audit log under your name.</p>
    <div class="row">
      <label for={`ex-m-${uid}`}>Minutes ({EXTEND_MIN}–{EXTEND_MAX})</label>
      <input id={`ex-m-${uid}`} bind:this={input} bind:value={raw} inputmode="numeric" autocomplete="off" aria-invalid={fieldError ? "true" : undefined} aria-describedby={fieldError ? `ex-e-${uid}` : undefined} disabled={busy} data-testid="admin-extend-minutes" />
    </div>
    <div class="quick" role="group" aria-label="Quick amounts">
      {#each EXTEND_QUICK as n (n)}<button type="button" onclick={() => quick(n)} disabled={busy} data-testid={`admin-extend-quick-${n}`}>+{n} min</button>{/each}
    </div>
    {#if fieldError}<p class="err" id={`ex-e-${uid}`} role="alert" data-testid="admin-extend-field-error">{fieldError}</p>{/if}
    {#if error}
      <p class="err" role="alert" data-testid="admin-extend-error">{error}{#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>
    {/if}
    {#if done}
      <p class="ok" role="status" data-testid="admin-extend-done">New expiry: <strong>{expiryLabel(done.expiresAt)}</strong>.{#if done.clamped} It was limited to the end of this workspace's class code; to give it more time, extend the code (seat expiry) first.{/if}</p>
    {/if}
    <div class="buttons">
      <button type="button" onclick={cancel} disabled={busy} data-testid="admin-extend-cancel">{done ? "Close" : "Cancel"}</button>
      <button type="submit" class="primary" disabled={busy} data-testid="admin-extend-confirm">{busy ? "Extending…" : done ? "Extend again" : "Extend"}</button>
    </div>
  </form>
</dialog>

<style>
  .extend { background: none; color: var(--link); border: 1px solid var(--border); border-radius: 6px; padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; margin-right: 4px; }
  .extend:hover { border-color: var(--link); }
  .extend:focus-visible, dialog button:focus-visible, input:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  dialog { margin: auto; max-width: min(440px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); white-space: normal; text-align: left; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0 0 8px; }
  p { margin: 0 0 12px; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
  .row { display: flex; align-items: center; gap: 10px; margin-bottom: 10px; font-size: 14px; }
  input { width: 90px; font: inherit; padding: 5px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface2); color: var(--text); }
  input[aria-invalid="true"] { border-color: var(--danger); }
  .quick { display: flex; gap: 8px; margin-bottom: 12px; }
  .quick button, .buttons button { font: inherit; font-size: 13px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  .buttons { display: flex; gap: 10px; justify-content: flex-end; }
  .buttons .primary { background: var(--link); border-color: var(--link); color: #fff; }
  button:disabled { opacity: 0.6; cursor: default; }
  .err { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--danger); border-radius: 6px; font-size: 13px; }
  .err a { color: var(--link); margin-left: 6px; }
  .ok { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--ok, #2e9e5b); border-radius: 6px; font-size: 13px; }
</style>
