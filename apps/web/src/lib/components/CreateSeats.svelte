<script lang="ts">
  import { codesCsv, checkKey, createSeats, daysToMinutes, importSeatsCsv, MAX_IMPORT_BYTES, SEATS_CSV_TEMPLATE, parseKeyedLines, parseLabelLines, MAX_SEATS, type IssuedSeat, type SeatDefaults } from "$lib/admin-seats";
  import { notifyAdminChanged } from "$lib/admin-actions";

  // Create class seats (dashboard). Two ways in: labels + ONE shared agent key, or pasted `label,key` lines (the format of
  // scripts/seats.ts, one key per seat). Agent keys are WRITE-ONLY: they live only in the two inputs below, the input is
  // emptied the moment Create is pressed (before the request is even sent), they are never put in storage, a URL or the
  // DOM as text, and nothing the server answers contains one. The class codes it returns are shown ONCE, in a copyable /
  // downloadable CSV, and dropped from memory when the dialog is closed.
  let { defaults, onclosed }: { defaults: SeatDefaults; onclosed?: () => void } = $props();

  type Mode = "shared" | "lines";
  let dlg: HTMLDialogElement | undefined = $state();
  let mode = $state<Mode>("shared");
  let labelsText = $state("");
  let sharedKey = $state("");
  let keyedText = $state("");
  let expiry = $state<string>("default"); // "default" or a number of days
  let busy = $state(false);
  let error = $state<string | null>(null);
  let signedOut = $state(false);
  let issued = $state<{ seats: IssuedSeat[]; csv: string } | null>(null);
  let copied = $state<"" | "ok" | "fail">("");
  let csvArea: HTMLTextAreaElement | undefined = $state();
  let showErrors = $state(false);
  let importNote = $state<string | null>(null);
  let importErr = $state<string | null>(null);
  let fileInput: HTMLInputElement | undefined = $state();

  const PRESETS = [1, 3, 7, 14, 30];
  const defaultDays = $derived(Math.max(1, Math.round(defaults.ttlMin / 1440)));
  const labels = $derived(parseLabelLines(labelsText));
  const keyed = $derived(parseKeyedLines(keyedText));
  const keyCheck = $derived(sharedKey ? checkKey(sharedKey) : { ok: false as const, message: "Enter the key." });
  const count = $derived(mode === "shared" ? labels.rows.length : keyed.rows.length);
  const problems = $derived(mode === "shared" ? [...labels.errors.map((e) => (e.line ? `Line ${e.line}: ${e.message}` : e.message)), ...(keyCheck.ok ? [] : [`Shared key: ${keyCheck.message}`])] : keyed.errors.map((e) => (e.line ? `Line ${e.line}: ${e.message}` : e.message)));
  const ready = $derived(count > 0 && problems.length === 0);

  export function open() {
    mode = "shared"; labelsText = ""; sharedKey = ""; keyedText = ""; expiry = "default"; error = null; signedOut = false; issued = null; copied = ""; showErrors = false; busy = false; importNote = null; importErr = null;
    dlg?.showModal();
  }
  function close() { if (!busy) dlg?.close(); }
  function wipe() { sharedKey = ""; keyedText = ""; labelsText = ""; issued = null; copied = ""; }

  async function submit(e: Event) {
    e.preventDefault();
    if (busy) return; // a double click or Enter-then-click sends nothing the second time
    showErrors = true;
    if (!ready) return;
    busy = true; error = null; signedOut = false;
    const expiresInMin = expiry === "default" ? undefined : daysToMinutes(Number(expiry));
    // Build the request from the inputs, then empty them BEFORE sending: the key is not in the page while the request is in flight.
    const body = mode === "shared" ? { seats: labels.rows.map((label) => ({ label })), sharedKey, expiresInMin } : { seats: keyed.rows, expiresInMin };
    sharedKey = ""; keyedText = "";
    const r = await createSeats(body);
    body.seats.length = 0;
    busy = false;
    if (r.ok) {
      issued = { seats: r.seats, csv: codesCsv(r.seats) };
      labelsText = "";
      notifyAdminChanged();
      return;
    }
    error = r.message + (mode === "shared" ? " The key field was cleared for safety: enter it again." : " The pasted lines were cleared for safety (they contained keys): paste them again.");
    if (r.kind === "signin") signedOut = true;
  }

  async function onFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const f = input.files?.[0];
    importNote = null; importErr = null;
    if (!f) return;
    if (f.size > MAX_IMPORT_BYTES) { importErr = "That file is too large for a seats list."; input.value = ""; return; }
    const r = importSeatsCsv(await f.text());
    input.value = "";
    if (!r.ok) { importErr = r.message; return; }
    mode = r.mode; showErrors = false;
    if (r.mode === "shared") { labelsText = r.text; keyedText = ""; importNote = `${r.count} seat${r.count === 1 ? "" : "s"} imported. Now enter the shared key below.`; }
    else { keyedText = r.text; labelsText = ""; sharedKey = ""; importNote = `${r.count} seat${r.count === 1 ? "" : "s"} imported, each with its own key (hidden). Check the count, then press Create.`; }
  }
  function downloadTemplate() {
    const url = URL.createObjectURL(new Blob([SEATS_CSV_TEMPLATE], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = "seats-template.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function copy() {
    if (!issued) return;
    try { await navigator.clipboard.writeText(issued.csv); copied = "ok"; }
    catch { csvArea?.focus(); csvArea?.select(); copied = document.execCommand?.("copy") ? "ok" : "fail"; }
  }
  function download() {
    if (!issued) return;
    const url = URL.createObjectURL(new Blob([issued.csv], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url; a.download = "class-codes.csv";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<dialog bind:this={dlg} aria-labelledby="cs-title" oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={() => { wipe(); error = null; onclosed?.(); }} data-testid="seats-create-dialog">
  {#if issued}
    <h3 id="cs-title">{issued.seats.length} class code{issued.seats.length === 1 ? "" : "s"} created</h3>
    <p class="warn" role="status" data-testid="seats-issued-note"><strong>This is the only time the codes are shown.</strong> Copy or download them now; afterwards the list shows them masked. Anyone with a code can start a workspace on that seat's key.</p>
    <textarea bind:this={csvArea} readonly rows="8" aria-label="Class codes as label,code lines" spellcheck="false" data-testid="seats-issued-csv" value={issued.csv}></textarea>
    <div class="buttons">
      <span class="copied" role="status">{copied === "ok" ? "Copied." : copied === "fail" ? "Copy failed: select the text and copy by hand." : ""}</span>
      <button type="button" onclick={copy} data-testid="seats-issued-copy">Copy</button>
      <button type="button" onclick={download} data-testid="seats-issued-download">Download CSV</button>
      <button type="button" class="primary" onclick={close} data-testid="seats-issued-done">Done</button>
    </div>
  {:else}
    <form onsubmit={submit} novalidate autocomplete="off">
      <h3 id="cs-title">Create class seats</h3>
      <fieldset class="modes">
        <legend>How do you want to give the seats an agent key?</legend>
        <label><input type="radio" name="cs-mode" value="shared" bind:group={mode} disabled={busy} data-testid="seats-mode-shared" /> Labels, with <strong>one shared key</strong> for all</label>
        <label><input type="radio" name="cs-mode" value="lines" bind:group={mode} disabled={busy} data-testid="seats-mode-lines" /> Paste <code>label,key</code> lines (a key per seat)</label>
      </fieldset>

      <div class="import">
        <button type="button" onclick={() => fileInput?.click()} disabled={busy} data-testid="seats-import">Import CSV…</button>
        <button type="button" onclick={downloadTemplate} disabled={busy} data-testid="seats-template">Download template</button>
        <input type="file" accept=".csv,text/csv" bind:this={fileInput} onchange={onFile} hidden aria-label="Seats CSV file" data-testid="seats-file" />
      </div>
      {#if importNote}<p class="help" role="status" data-testid="seats-import-note">{importNote}</p>{/if}
      {#if importErr}<p class="err" role="alert" data-testid="seats-import-error">{importErr}</p>{/if}

      {#if mode === "shared"}
        <label class="field" for="cs-labels">Labels, one per line (a name, a laptop number…)</label>
        <textarea id="cs-labels" rows="6" bind:value={labelsText} disabled={busy} spellcheck="false" autocomplete="off" placeholder={"Ana Lopez\nBo Chen\nLaptop 14"} data-testid="seats-labels"></textarea>
        <label class="field" for="cs-key">Agent API key (shared by every seat above)</label>
        <input id="cs-key" type="password" bind:value={sharedKey} disabled={busy} autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" aria-describedby="cs-key-help" data-testid="seats-shared-key" />
        <p id="cs-key-help" class="help">Write-only: it is stored on the server and never shown again, not even to you.</p>
      {:else}
        <label class="field" for="cs-lines">Lines of <code>label,key</code> (same format as <code>scripts/seats.ts</code>; the key is after the last comma)</label>
        <textarea id="cs-lines" class="masked" rows="6" bind:value={keyedText} disabled={busy} spellcheck="false" autocomplete="off" autocapitalize="off" data-lpignore="true" data-1p-ignore="true" aria-describedby="cs-lines-help" data-testid="seats-lines"></textarea>
        <p id="cs-lines-help" class="help">The text is hidden as you paste it. Write-only: keys are stored on the server and never shown again; this box is emptied when you press Create.</p>
      {/if}

      <div class="row">
        <label for="cs-exp">Codes expire</label>
        <select id="cs-exp" bind:value={expiry} disabled={busy} data-testid="seats-expiry">
          <option value="default">Server default ({defaultDays} day{defaultDays === 1 ? "" : "s"})</option>
          {#each PRESETS as d (d)}<option value={String(d)}>{d} day{d === 1 ? "" : "s"}{d === 14 ? " (program)" : ""}</option>{/each}
        </select>
      </div>

      <p class="count" role="status" data-testid="seats-count">{count} seat{count === 1 ? "" : "s"} ready{count > MAX_SEATS ? ` (at most ${MAX_SEATS})` : ""}.{#if mode === "lines" && keyed.rows.length} Labels: {keyed.rows.slice(0, 6).map((r) => r.label).join(", ")}{keyed.rows.length > 6 ? ", …" : ""}{/if}</p>
      {#if showErrors && problems.length}
        <ul class="err" role="alert" data-testid="seats-problems">{#each problems.slice(0, 8) as p}<li>{p}</li>{/each}{#if problems.length > 8}<li>…and {problems.length - 8} more.</li>{/if}</ul>
      {/if}
      {#if error}<p class="err" role="alert" data-testid="seats-create-error">{error}{#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}

      <div class="buttons">
        <button type="button" onclick={close} disabled={busy} data-testid="seats-create-cancel">Cancel</button>
        <button type="submit" class="primary" disabled={busy} data-testid="seats-create-submit">{busy ? "Creating…" : "Create seats"}</button>
      </div>
    </form>
  {/if}
</dialog>

<style>
  .import { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 8px; }
  dialog { margin: auto; width: min(560px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); white-space: normal; text-align: left; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0 0 10px; }
  fieldset { border: 0; padding: 0; margin: 0 0 10px; display: grid; gap: 4px; font-size: 14px; }
  legend { padding: 0; margin-bottom: 4px; color: var(--muted); font-size: 13px; }
  .field { display: block; font-size: 13px; color: var(--muted); margin: 10px 0 4px; }
  textarea, input[type="password"], select { width: 100%; box-sizing: border-box; font: inherit; font-size: 13px; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface2); color: var(--text); }
  textarea { font-family: var(--mono); resize: vertical; }
  textarea.masked { -webkit-text-security: disc; }
  
  .row { display: flex; gap: 10px; align-items: center; margin: 12px 0 4px; font-size: 14px; }
  .help { margin: 4px 0 0; font-size: 12px; color: var(--muted); }
  .count { margin: 10px 0 6px; font-size: 13px; color: var(--muted); }
  .warn { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: 6px; font-size: 13px; margin: 0 0 10px; }
  .err { padding: 8px 10px; border: 1px solid var(--border); border-left: 3px solid var(--danger); border-radius: 6px; font-size: 13px; margin: 8px 0; list-style-position: inside; }
  .err a { color: var(--link); margin-left: 6px; }
  .buttons { display: flex; gap: 10px; justify-content: flex-end; align-items: center; margin-top: 12px; }
  .copied { margin-right: auto; font-size: 13px; color: var(--muted); }
  .buttons button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  .buttons .primary { background: var(--link); border-color: var(--link); color: #fff; }
  button:disabled { opacity: 0.6; cursor: default; }
  code { font-family: var(--mono); font-size: 12px; }
  :is(button, input, textarea, select):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
</style>
