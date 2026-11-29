<script lang="ts">
  import { destroyWorkspace, notifyAdminChanged } from "$lib/admin-actions";

  // Reusable destroy action (#76): the row button of the table now, the detail drawer (#75) later. It owns the confirm
  // step and the call; the caller only says what to call the workspace. A native <dialog> gives the focus trap, ESC to
  // cancel and focus return to the button for free. Nothing is edited optimistically: on success it announces the change
  // (the table and audit panel refetch) and closes.
  let { id, owner, lesson = null, ondone }: { id: string; owner: string; lesson?: string | null; ondone?: (already: boolean) => void } = $props();

  let dlg: HTMLDialogElement | undefined = $state();
  let busy = $state(false);
  let error = $state<string | null>(null);
  let signedOut = $state(false);
  const short = $derived(id.slice(0, 8));

  function open() {
    error = null;
    dlg?.showModal();
  }
  function cancel() {
    if (!busy) dlg?.close();
  }
  async function confirm() {
    if (busy) return;
    busy = true;
    error = null;
    const r = await destroyWorkspace(id);
    busy = false;
    if (r.ok) {
      dlg?.close();
      notifyAdminChanged();
      ondone?.(r.already);
      return;
    }
    error = r.message;
    if (r.kind === "signin") signedOut = true;
  }
</script>

<button type="button" class="destroy" onclick={open} aria-label={`Destroy workspace ${id}`} aria-haspopup="dialog" data-testid="admin-ws-destroy">Destroy</button>

<dialog bind:this={dlg} aria-labelledby={`dd-t-${short}`} aria-describedby={`dd-d-${short}`} onclose={() => { error = null; }} oncancel={(e) => { if (busy) e.preventDefault(); }} data-testid="admin-destroy-dialog">
  <h3 id={`dd-t-${short}`}>Destroy workspace {short}?</h3>
  <p id={`dd-d-${short}`}>
    This stops workspace <code>{id}</code> owned by <strong>{owner}</strong>{#if lesson}&nbsp;(lesson {lesson}){/if} and deletes its files.
    <strong>This cannot be undone</strong>, and no snapshot is taken. The action is recorded in the audit log under your name.
  </p>
  {#if error}
    <p class="err" role="alert" data-testid="admin-destroy-error">
      {error}
      {#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}
    </p>
  {/if}
  <div class="buttons">
    <button type="button" onclick={cancel} disabled={busy} data-testid="admin-destroy-cancel">Cancel</button>
    <button type="button" class="danger" onclick={confirm} disabled={busy} data-testid="admin-destroy-confirm">{busy ? "Destroying…" : error ? "Try again" : "Destroy workspace"}</button>
  </div>
</dialog>

<style>
  .destroy { background: none; color: var(--danger); border: 1px solid var(--border); border-radius: 6px; padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; }
  .destroy:hover { border-color: var(--danger); background: var(--danger-soft); }
  .destroy:focus-visible, dialog button:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  dialog { margin: auto; max-width: min(480px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); white-space: normal; text-align: left; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0 0 10px; }
  p { margin: 0 0 12px; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
  code { font-family: var(--mono); font-size: 12px; }
  .err { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--danger); border-radius: 6px; font-size: 13px; }
  .err a { color: var(--link); margin-left: 6px; }
  .buttons { display: flex; gap: 10px; justify-content: flex-end; }
  .buttons button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  .buttons button.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
  .buttons button:disabled { opacity: 0.6; cursor: default; }
</style>
