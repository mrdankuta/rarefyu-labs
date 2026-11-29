<script lang="ts">
  import { onMount } from "svelte";
  import { ADMIN_CHANGED, notifyAdminChanged } from "$lib/admin-actions";
  import { getCreationPaused, reconcilePreview, reconcileRun, setCreationPaused, type ReconcileDone, type ReconcilePreview } from "$lib/admin-controls";

  // Host-wide admin actions (#77): pause/resume creation and reconcile. Nothing is edited optimistically: every success
  // announces the change (table, overview and audit refetch) and the pause state is re-read from the server.
  let paused = $state<boolean | null>(null);
  let pauseBusy = $state(false);
  let pauseError = $state<string | null>(null);
  let pauseDlg: HTMLDialogElement | undefined = $state();

  let recDlg: HTMLDialogElement | undefined = $state();
  let recStep = $state<"idle" | "previewing" | "preview" | "running" | "done">("idle");
  let preview = $state<ReconcilePreview | null>(null);
  let result = $state<ReconcileDone | null>(null);
  let recError = $state<string | null>(null);
  let signedOut = $state(false);

  async function readState() {
    const r = await getCreationPaused();
    if (r.ok) { paused = r.paused; pauseError = null; }
    else { pauseError = r.message; if (r.kind === "signin") signedOut = true; }
  }
  onMount(() => {
    void readState();
    const on = () => void readState();
    document.addEventListener(ADMIN_CHANGED, on);
    return () => document.removeEventListener(ADMIN_CHANGED, on);
  });

  async function apply(next: boolean) {
    if (pauseBusy) return;
    pauseBusy = true; pauseError = null; signedOut = false;
    const r = await setCreationPaused(next);
    pauseBusy = false;
    if (r.ok) { paused = r.paused; pauseDlg?.close(); notifyAdminChanged(); return; }
    pauseError = r.message;
    if (r.kind === "signin") signedOut = true;
  }
  function toggle() {
    if (paused === null) return;
    if (paused) void apply(false); // resuming needs no confirmation
    else { pauseError = null; signedOut = false; pauseDlg?.showModal(); }
  }

  async function openReconcile() {
    recStep = "previewing"; preview = null; result = null; recError = null; signedOut = false;
    recDlg?.showModal();
    const r = await reconcilePreview();
    if (r.ok) { preview = r; recStep = "preview"; return; }
    recError = r.message; recStep = "idle";
    if (r.kind === "signin") signedOut = true;
  }
  async function runReconcile() {
    if (recStep === "running") return;
    recStep = "running"; recError = null; signedOut = false;
    const r = await reconcileRun();
    if (r.ok) { result = r; recStep = "done"; notifyAdminChanged(); return; }
    recError = r.message; recStep = "preview";
    if (r.kind === "signin") signedOut = true;
  }
  const closeRec = () => { if (recStep !== "running") recDlg?.close(); };
</script>

<div class="actions" data-testid="admin-actions" role="group" aria-label="Host actions">
  <div class="card">
    <h2>Workspace creation</h2>
    <p class="state" role="status" data-testid="admin-creation-state">
      {#if paused === null}Checking…{:else if paused}<strong class="paused">Paused</strong>: new workspaces cannot be created and sleeping ones cannot be woken. Running workspaces are not affected.{:else}<strong>Open</strong>: students can create workspaces.{/if}
    </p>
    <button type="button" onclick={toggle} disabled={paused === null || pauseBusy} aria-haspopup={paused ? undefined : "dialog"} data-testid="admin-pause-toggle">{pauseBusy ? "Working…" : paused ? "Resume creation" : "Pause creation"}</button>
    {#if pauseError}<p class="err" role="alert" data-testid="admin-pause-error">{pauseError}{#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}
  </div>
  <div class="card">
    <h2>Reconcile</h2>
    <p class="state">Compare the workspace host with the session list: leftovers with no session are removed and sessions whose workspace vanished are marked lost. You see a preview first.</p>
    <button type="button" onclick={openReconcile} aria-haspopup="dialog" data-testid="admin-reconcile-open">Reconcile…</button>
  </div>
</div>

<dialog bind:this={pauseDlg} aria-labelledby="pause-t" aria-describedby="pause-d" onclose={() => { pauseError = null; signedOut = false; }} oncancel={(e) => { if (pauseBusy) e.preventDefault(); }} data-testid="admin-pause-dialog">
  <h3 id="pause-t">Pause workspace creation?</h3>
  <p id="pause-d">Nobody can start a new workspace, and hibernated workspaces cannot be woken, until you resume. Workspaces that are running keep working. The action is recorded in the audit log under your name.</p>
  {#if pauseError}<p class="err" role="alert">{pauseError}</p>{/if}
  <div class="buttons">
    <button type="button" onclick={() => pauseDlg?.close()} disabled={pauseBusy} data-testid="admin-pause-cancel">Cancel</button>
    <button type="button" class="danger" onclick={() => apply(true)} disabled={pauseBusy} data-testid="admin-pause-confirm">{pauseBusy ? "Pausing…" : "Pause creation"}</button>
  </div>
</dialog>

<dialog bind:this={recDlg} aria-labelledby="rec-t" oncancel={(e) => { if (recStep === "running") e.preventDefault(); }} data-testid="admin-reconcile-dialog">
  <h3 id="rec-t">Reconcile workspaces</h3>
  {#if recStep === "previewing"}
    <p role="status">Checking what would be removed…</p>
  {:else if recStep === "preview" && preview}
    <p data-testid="admin-reconcile-preview">
      Would remove <strong>{preview.counts.orphans}</strong> leftover workspace{preview.counts.orphans === 1 ? "" : "s"} with no session
      and mark <strong>{preview.counts.lost}</strong> session{preview.counts.lost === 1 ? "" : "s"} lost (workspace missing).
      {#if preview.counts.orphans + preview.counts.lost === 0}Nothing to do.{:else}Removal deletes those workspaces' files and <strong>cannot be undone</strong>. Workspaces that are still starting are never touched.{/if}
    </p>
    {#if preview.orphans.length}<details><summary>Workspace ids to remove</summary><ul>{#each preview.orphans as o (o)}<li><code>{o}</code></li>{/each}</ul></details>{/if}
    {#if preview.lost.length}<details><summary>Lost session ids to mark ended</summary><ul>{#each preview.lost as l (l)}<li><code>{l}</code></li>{/each}</ul></details>{/if}
  {:else if recStep === "running"}
    <p role="status">Reconciling… this can take up to a minute.</p>
  {:else if recStep === "done" && result}
    <p role="status" data-testid="admin-reconcile-result">Removed <strong>{result.removed}</strong>, marked lost <strong>{result.lost}</strong>, errors <strong>{result.errors}</strong>{#if result.timedOut} (stopped at the time limit; run again){/if}, in {result.durationMs} ms.</p>
  {/if}
  {#if recError}<p class="err" role="alert" data-testid="admin-reconcile-error">{recError}{#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}
  <div class="buttons">
    <button type="button" onclick={closeRec} disabled={recStep === "running"} data-testid="admin-reconcile-cancel">{recStep === "done" ? "Close" : "Cancel"}</button>
    {#if recStep === "preview" && preview && preview.counts.orphans + preview.counts.lost > 0}
      <button type="button" class="danger" onclick={runReconcile} data-testid="admin-reconcile-confirm">{recError ? "Try again" : "Remove them"}</button>
    {/if}
  </div>
</dialog>

<style>
  .actions { display: flex; gap: 16px; flex-wrap: wrap; margin-bottom: 20px; }
  .card { flex: 1 1 320px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); padding: 14px 16px; }
  h2 { font-family: var(--display); font-size: 15px; margin: 0 0 6px; }
  .state { margin: 0 0 10px; font-size: 13px; color: var(--muted); line-height: 1.45; }
  .paused { color: var(--danger); }
  .card > button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  button:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  button:disabled { opacity: 0.6; cursor: default; }
  dialog { margin: auto; max-width: min(480px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); white-space: normal; text-align: left; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0 0 10px; }
  dialog p { margin: 0 0 12px; font-size: 14px; line-height: 1.45; overflow-wrap: anywhere; }
  code { font-family: var(--mono); font-size: 12px; }
  ul { margin: 6px 0 12px; padding-left: 18px; max-height: 160px; overflow: auto; }
  .err { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--danger); border-radius: 6px; font-size: 13px; }
  .err a { color: var(--link); margin-left: 6px; }
  .buttons { display: flex; gap: 10px; justify-content: flex-end; }
  .buttons button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  .buttons button.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
</style>
