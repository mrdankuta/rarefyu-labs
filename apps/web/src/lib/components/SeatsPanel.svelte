<script lang="ts">
  import { onMount } from "svelte";
  import { ADMIN_CHANGED, notifyAdminChanged } from "$lib/admin-actions";
  import {
    checkKey,
    daysToMinutes,
    DEFAULT_SEAT_FILTER,
    filterAndSortSeats,
    hasActiveSeatFilters,
    listSeats,
    nextSeatSort,
    revealSeatCode,
    revokeSeat,
    rotateSeatKey,
    SEAT_STATUS_OPTIONS,
    seatAriaSort,
    seatBatches,
    setSeatExpiry,
    statusWord,
    type Applied,
    type SeatDefaults,
    type SeatFilterState,
    type SeatRow,
    type SeatSortKey,
    type SeatUsageFilter,
  } from "$lib/admin-seats";
  import CreateSeats from "./CreateSeats.svelte";

  // Class seats (dashboard): list, create, revoke, extend/shorten, replace the key. Nothing is edited optimistically: every
  // success refetches the list from the server. Labels are rendered as text only (Svelte escapes; no {@html}). A seat's
  // class code is shown masked here, as everywhere after it was issued; an agent key is never shown and is only ever typed
  // into the write-only "Replace key" box below.
  let seats = $state<SeatRow[]>([]);
  let defaults = $state<SeatDefaults>({ ttlMin: 1440, maxTtlMin: 86_400, maxPerCall: 500 });
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let signedOut = $state(false);
  let loading = $state(false);
  let notice = $state<string | null>(null);
  let create: CreateSeats | undefined = $state();
  let seq = 0;

  async function load() {
    const mine = ++seq;
    loading = true;
    const r = await listSeats();
    if (mine !== seq) return;
    loading = false;
    if (r.ok) { seats = r.seats; defaults = r.defaults; loaded = true; error = null; signedOut = false; return; }
    error = r.message; signedOut = r.kind === "signin";
  }
  onMount(() => {
    void load();
    const on = () => void load();
    document.addEventListener(ADMIN_CHANGED, on);
    return () => document.removeEventListener(ADMIN_CHANGED, on);
  });

  const counts = $derived({ active: seats.filter((s) => s.status === "active").length, expired: seats.filter((s) => s.status === "expired").length, revoked: seats.filter((s) => s.status === "revoked").length, inUse: seats.filter((s) => s.inUse).length });
  let filter = $state<SeatFilterState>({ ...DEFAULT_SEAT_FILTER });
  const batches = $derived(seatBatches(seats));
  const filtered = $derived(filterAndSortSeats(seats, filter));
  const filteredActive = $derived(hasActiveSeatFilters(filter));
  function setFilter(patch: Partial<SeatFilterState>) { filter = { ...filter, ...patch }; }
  function clearFilters() { filter = { ...filter, q: "", status: "", batch: "", usage: "" }; }
  function sortBy(key: SeatSortKey) { filter = nextSeatSort(filter, key); }
  const when = (iso: string) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—"; };
  const left = (iso: string) => { const m = Math.round((Date.parse(iso) - Date.now()) / 60_000); if (!Number.isFinite(m)) return ""; if (m <= 0) return "ended"; return m >= 2880 ? `in ${Math.round(m / 1440)} days` : m >= 120 ? `in ${Math.round(m / 60)} h` : `in ${m} min`; };

  // --- one small dialog per action, shared by all rows ---
  type Which = "revoke" | "expiry" | "key" | "code";
  let target = $state<SeatRow | null>(null);
  let which = $state<Which | null>(null);
  let dlg: HTMLDialogElement | undefined = $state();
  let busy = $state(false);
  let dlgError = $state<string | null>(null);
  let dlgSignedOut = $state(false);
  let days = $state("14");
  let newKey = $state("");
  let keyTouched = $state(false);
  let keyDone = $state<Applied | null>(null);
  let keyInput: HTMLInputElement | undefined = $state();
  let shownCode = $state<string | null>(null);
  let copied = $state(false);

  function openFor(w: Which, s: SeatRow) {
    target = s; which = w; dlgError = null; dlgSignedOut = false; busy = false; newKey = ""; keyTouched = false; keyDone = null; shownCode = null; copied = false;
    days = String(Math.max(1, Math.round(defaults.ttlMin / 1440)));
    dlg?.showModal();
    if (w === "key") queueMicrotask(() => keyInput?.focus());
    if (w === "code") void doReveal();
  }
  async function doReveal() {
    if (busy || !target) return;
    busy = true; dlgError = null;
    const r = await revealSeatCode(target.id);
    busy = false;
    if (!r.ok) return fail(r);
    shownCode = r.code;
  }
  async function copyCode() {
    if (!shownCode) return;
    try { await navigator.clipboard.writeText(shownCode); copied = true; } catch { copied = false; }
  }
  const closeDlg = () => { if (!busy) dlg?.close(); };
  function after(msg: string) { notice = msg; dlg?.close(); notifyAdminChanged(); }
  function fail(r: { message: string; kind: string }) { dlgError = r.message; dlgSignedOut = r.kind === "signin"; }

  async function doRevoke() {
    if (busy || !target) return;
    busy = true; dlgError = null;
    const r = await revokeSeat(target.id);
    busy = false;
    if (!r.ok) return fail(r);
    after(r.already ? `"${target.label}" was already revoked.` : `"${target.label}" revoked.${r.workspaceEnded ? " Its workspace was ended." : ""}`);
  }
  const daysNum = $derived(/^[0-9]+$/.test(days.trim()) ? Number(days) : NaN);
  const daysOk = $derived(Number.isInteger(daysNum) && daysNum >= 0 && daysNum * 1440 <= defaults.maxTtlMin);
  async function doExpiry(minutes: number) {
    if (busy || !target) return;
    busy = true; dlgError = null;
    const r = await setSeatExpiry(target.id, minutes);
    busy = false;
    if (!r.ok) return fail(r);
    after(minutes === 0 ? `"${target.label}" ends now.` : `"${target.label}" now expires ${when(r.expiresAt)}.`);
  }
  const keyCheck = $derived(checkKey(newKey));
  async function doKey(e: Event) {
    e.preventDefault();
    if (busy || !target) return;
    keyTouched = true;
    if (!keyCheck.ok) { keyInput?.focus(); return; }
    busy = true; dlgError = null;
    const key = newKey;
    newKey = ""; if (keyInput) keyInput.value = ""; // emptied before the request is sent
    const r = await rotateSeatKey(target.id, key);
    busy = false;
    if (!r.ok) { fail(r); return; }
    keyDone = r.applied;
    notice = `Key replaced for "${target.label}".`;
    notifyAdminChanged();
  }
  const appliedText = (a: Applied) => a === "live" ? "The running workspace has the new key now (the chat agent restarts on its next use)." : a === "next-start" ? "The workspace is asleep or could not be reached: it gets the new key the next time the student opens it. New workspaces use it immediately." : "This seat has no workspace right now: its next workspace starts with the new key.";
</script>

<div class="card" data-testid="admin-seats">
  <div class="head">
    <h2>Seats</h2>
    <p class="sum" data-testid="seats-summary">
      {#if !loaded}Loading…{:else if filteredActive}Showing {filtered.length} of {seats.length} seat{seats.length === 1 ? "" : "s"} ({counts.active} active, {counts.inUse} in use, {counts.expired} expired, {counts.revoked} revoked).{:else}{seats.length} seat{seats.length === 1 ? "" : "s"}: {counts.active} active ({counts.inUse} in use), {counts.expired} expired, {counts.revoked} revoked.{/if}
    </p>
    <div class="head-actions">
      <button type="button" onclick={load} disabled={loading} data-testid="seats-refresh">{loading ? "Refreshing…" : "Refresh"}</button>
      <button type="button" class="primary" onclick={() => create?.open()} aria-haspopup="dialog" data-testid="seats-create-open">Create seats…</button>
    </div>
  </div>
  <form class="controls" role="search" aria-label="Filter seats" onsubmit={(e) => e.preventDefault()}>
    <label>Search
      <input type="search" placeholder="label, code, batch or id" value={filter.q} oninput={(e) => setFilter({ q: e.currentTarget.value })} data-testid="seats-search" autocomplete="off" />
    </label>
    <label>Status
      <select value={filter.status} onchange={(e) => setFilter({ status: e.currentTarget.value as SeatFilterState["status"] })} data-testid="seats-status">
        <option value="">All</option>
        {#each SEAT_STATUS_OPTIONS as st}<option value={st}>{statusWord(st)}</option>{/each}
      </select>
    </label>
    <label>Batch
      <select value={filter.batch} onchange={(e) => setFilter({ batch: e.currentTarget.value })} data-testid="seats-batch">
        <option value="">All</option>
        {#each batches as b}<option value={b}>{b.slice(0, 8)}</option>{/each}
        {#if filter.batch && !batches.includes(filter.batch)}<option value={filter.batch}>{filter.batch.slice(0, 8)}</option>{/if}
      </select>
    </label>
    <label>Workspace
      <select value={filter.usage} onchange={(e) => setFilter({ usage: e.currentTarget.value as SeatUsageFilter })} data-testid="seats-usage">
        <option value="">All</option>
        <option value="in-use">In use</option>
        <option value="unused">None</option>
      </select>
    </label>
    {#if filteredActive}
      <button type="button" class="clear-btn" onclick={clearFilters} data-testid="seats-clear">Clear</button>
    {/if}
  </form>
  {#if notice}<p class="ok" role="status" data-testid="seats-notice">{notice}</p>{/if}
  {#if error}<p class="err" role="alert" data-testid="seats-error">{error}{#if signedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}
  <div class="scroll">
    <table data-testid="seats-table">
      <caption class="sr">Class seats</caption>
      <thead>
        <tr>
          <th scope="col" class="sort" aria-sort={seatAriaSort(filter, "label")}>
            <button type="button" onclick={() => sortBy("label")} data-testid="seats-sort-label">Label<span class="arrow" aria-hidden="true">{filter.sort === "label" ? (filter.dir === "asc" ? "▲" : "▼") : ""}</span></button>
          </th>
          <th scope="col">Code</th>
          <th scope="col" class="sort" aria-sort={seatAriaSort(filter, "status")}>
            <button type="button" onclick={() => sortBy("status")} data-testid="seats-sort-status">Status<span class="arrow" aria-hidden="true">{filter.sort === "status" ? (filter.dir === "asc" ? "▲" : "▼") : ""}</span></button>
          </th>
          <th scope="col" class="sort" aria-sort={seatAriaSort(filter, "expires")}>
            <button type="button" onclick={() => sortBy("expires")} data-testid="seats-sort-expires">Expires<span class="arrow" aria-hidden="true">{filter.sort === "expires" ? (filter.dir === "asc" ? "▲" : "▼") : ""}</span></button>
          </th>
          <th scope="col" class="sort" aria-sort={seatAriaSort(filter, "batch")}>
            <button type="button" onclick={() => sortBy("batch")} data-testid="seats-sort-batch">Batch<span class="arrow" aria-hidden="true">{filter.sort === "batch" ? (filter.dir === "asc" ? "▲" : "▼") : ""}</span></button>
          </th>
          <th scope="col" class="sort" aria-sort={seatAriaSort(filter, "workspace")}>
            <button type="button" onclick={() => sortBy("workspace")} data-testid="seats-sort-workspace">Workspace<span class="arrow" aria-hidden="true">{filter.sort === "workspace" ? (filter.dir === "asc" ? "▲" : "▼") : ""}</span></button>
          </th>
          <th scope="col"><span class="sr">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {#each filtered as s (s.id)}
          <tr data-testid="seat-row" data-seat-id={s.id} data-status={s.status}>
            <td class="label">{s.label}</td>
            <td><code>{s.code}</code></td>
            <td><span class={`st st-${s.status}`}>{statusWord(s.status)}</span></td>
            <td title={s.expiresAt}>{#if s.status === "revoked"}—{:else}{when(s.expiresAt)} <span class="muted">{left(s.expiresAt)}</span>{/if}</td>
            <td><code title={s.batch ?? ""}>{s.batch ? s.batch.slice(0, 8) : "—"}</code></td>
            <td>{s.inUse ? "In use" : "None"}</td>
            <td class="acts">
              {#if s.status !== "revoked"}
                <button type="button" onclick={() => openFor("code", s)} aria-haspopup="dialog" aria-label={`Show code of ${s.label}`} data-testid="seat-show-code">Show code</button>
                <button type="button" onclick={() => openFor("expiry", s)} aria-haspopup="dialog" aria-label={`Change expiry of ${s.label}`} data-testid="seat-expiry">Expiry</button>
                <button type="button" onclick={() => openFor("key", s)} aria-haspopup="dialog" aria-label={`Replace key of ${s.label}`} data-testid="seat-key">Replace key</button>
                <button type="button" class="danger" onclick={() => openFor("revoke", s)} aria-haspopup="dialog" aria-label={`Revoke ${s.label}`} data-testid="seat-revoke">Revoke</button>
              {/if}
            </td>
          </tr>
        {:else}
          <tr><td colspan="7" class="empty" data-testid="seats-empty">{!loaded ? "Loading…" : filteredActive ? "No seats match these filters." : "No seats yet. Create seats to hand out class codes."}</td></tr>
        {/each}
      </tbody>
    </table>
  </div>
  <p class="foot">Class codes are masked here; "Show code" reveals one (audited). Agent keys are write-only: they are never displayed, not even here.</p>
</div>

<CreateSeats bind:this={create} {defaults} onclosed={() => void load()} />

<dialog bind:this={dlg} aria-labelledby="sp-title" oncancel={(e) => { if (busy) e.preventDefault(); }} onclose={() => { shownCode = null; newKey = ""; target = null; which = null; dlgError = null; }} data-testid="seat-dialog">
  {#if target && which === "revoke"}
    <h3 id="sp-title">Revoke "{target.label}"?</h3>
    <p>The class code stops working at once{target.inUse ? " and the student's running workspace is ended" : ""}. The stored key is wiped. A revoked code is never brought back. Recorded in the audit log under your name.</p>
  {:else if target && which === "code"}
    <h3 id="sp-title">Class code of "{target.label}"</h3>
    {#if shownCode}
      <p><code class="bigcode" data-testid="seat-code-shown">{shownCode}</code></p>
      <p class="muted">Anyone with this code can start a workspace on this seat's key. Showing it is recorded in the audit log under your name.</p>
    {:else if !dlgError}<p>Loading…</p>{/if}
  {:else if target && which === "expiry"}
    <h3 id="sp-title">Expiry of "{target.label}"</h3>
    <p>Now expires {when(target.expiresAt)}. The new expiry counts from now; a running workspace follows it.</p>
    <div class="row">
      <label for="sp-days">Expires in (days, 0 = end now)</label>
      <input id="sp-days" bind:value={days} inputmode="numeric" autocomplete="off" disabled={busy} aria-invalid={daysOk ? undefined : "true"} data-testid="seat-expiry-days" />
    </div>
    <div class="quick">{#each [1, 3, 7, 14, 30] as d (d)}<button type="button" onclick={() => (days = String(d))} disabled={busy}>{d} d</button>{/each}</div>
    {#if !daysOk}<p class="err" role="alert">Use a whole number of days from 0 to {Math.floor(defaults.maxTtlMin / 1440)}.</p>{/if}
  {:else if target && which === "key"}
    <form onsubmit={doKey} novalidate autocomplete="off">
      <h3 id="sp-title">Replace the key of "{target.label}"</h3>
      {#if keyDone}
        <p class="ok" role="status" data-testid="seat-key-done">{appliedText(keyDone)}</p>
      {:else}
        <p>The class code stays the same. The old key is overwritten and cannot be read back.</p>
        <label for="sp-key">New agent API key</label>
        <input id="sp-key" type="password" bind:this={keyInput} bind:value={newKey} disabled={busy} autocomplete="off" autocapitalize="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" aria-invalid={keyTouched && !keyCheck.ok ? "true" : undefined} data-testid="seat-key-input" />
        {#if keyTouched && !keyCheck.ok}<p class="err" role="alert" data-testid="seat-key-error">{keyCheck.message}</p>{/if}
      {/if}
      {#if dlgError}<p class="err" role="alert" data-testid="seat-dialog-error">{dlgError}{#if dlgSignedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}
      <div class="buttons">
        <button type="button" onclick={closeDlg} disabled={busy} data-testid="seat-dialog-cancel">{keyDone ? "Close" : "Cancel"}</button>
        {#if !keyDone}<button type="submit" class="primary" disabled={busy} data-testid="seat-key-submit">{busy ? "Saving…" : "Replace key"}</button>{/if}
      </div>
    </form>
  {/if}
  {#if which !== "key"}
    {#if dlgError}<p class="err" role="alert" data-testid="seat-dialog-error">{dlgError}{#if dlgSignedOut}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}</p>{/if}
    <div class="buttons">
      <button type="button" onclick={closeDlg} disabled={busy} data-testid="seat-dialog-cancel">Cancel</button>
      {#if which === "code" && shownCode}<button type="button" class="primary" onclick={copyCode} data-testid="seat-code-copy">{copied ? "Copied" : "Copy"}</button>{/if}
      {#if which === "revoke"}<button type="button" class="primary danger" onclick={doRevoke} disabled={busy} data-testid="seat-revoke-confirm">{busy ? "Revoking…" : "Revoke"}</button>{/if}
      {#if which === "expiry"}<button type="button" class="primary" onclick={() => doExpiry(daysToMinutes(daysNum))} disabled={busy || !daysOk} data-testid="seat-expiry-confirm">{busy ? "Saving…" : daysNum === 0 ? "End now" : "Set expiry"}</button>{/if}
    </div>
  {/if}
</dialog>

<style>
  .card { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 14px 16px; margin: 0 0 24px; }
  .head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; margin-bottom: 10px; }
  h2 { font-family: var(--display); font-size: 16px; margin: 0; }
  .sum { margin: 0; font-size: 13px; color: var(--muted); }
  .head-actions { margin-left: auto; display: flex; gap: 8px; }
  .controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; margin-bottom: 12px; }
  .controls label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
  .controls input[type="search"], .controls select { background: var(--surface2); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font: inherit; font-size: 13px; min-width: 130px; }
  .controls input[type="search"] { min-width: 230px; }
  .clear-btn { padding: 6px 10px; }
  button { font: inherit; font-size: 13px; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--border); background: var(--surface2); color: var(--text); cursor: pointer; }
  button.primary { background: var(--link); border-color: var(--link); color: #fff; }
  button.danger { color: var(--danger); }
  button.primary.danger { background: var(--danger); border-color: var(--danger); color: #fff; }
  button:disabled { opacity: .6; cursor: default; }
  :is(button, input, select):focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .scroll { overflow-x: auto; max-height: 420px; overflow-y: auto; }
  table { width: 100%; min-width: 760px; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; padding: 6px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); border-bottom: 1px solid var(--border); position: sticky; top: 0; background: var(--surface); }
  th.sort { padding: 0; }
  th.sort button { all: unset; box-sizing: border-box; width: 100%; padding: 6px 10px; cursor: pointer; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); display: flex; gap: 4px; align-items: center; }
  th.sort button:hover { color: var(--text); }
  th.sort button:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  th[aria-sort="ascending"] button, th[aria-sort="descending"] button { color: var(--text); }
  .arrow { font-size: 9px; width: 10px; }
  td { padding: 6px 10px; border-top: 1px solid var(--border); vertical-align: middle; overflow-wrap: anywhere; }
  td.label { font-weight: 500; }
  td.empty { text-align: center; color: var(--muted); padding: 18px 10px; }
  td.acts { white-space: nowrap; text-align: right; }
  td.acts button { padding: 3px 9px; font-size: 12px; margin-left: 4px; }
  code { font-family: var(--mono); font-size: 12px; white-space: nowrap; }
  code.bigcode { font-size: 22px; letter-spacing: .08em; user-select: all; }
  .muted { color: var(--muted); }
  .st { white-space: nowrap; font-size: 12px; padding: 1px 8px; border-radius: 10px; border: 1px solid var(--border); }
  .st-active { border-color: var(--ok, #2e9e5b); }
  .st-revoked { color: var(--danger); border-color: var(--danger); }
  .st-expired { color: var(--muted); }
  .foot { margin: 10px 0 0; font-size: 12px; color: var(--muted); }
  .ok, .err { padding: 8px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; margin: 0 0 10px; }
  .ok { border-left: 3px solid var(--ok, #2e9e5b); }
  .err { border-left: 3px solid var(--danger); }
  .err a { color: var(--link); margin-left: 6px; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  dialog { margin: auto; max-width: min(460px, calc(100vw - 32px)); padding: 20px 22px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text); white-space: normal; text-align: left; }
  dialog::backdrop { background: rgba(0, 0, 0, 0.45); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0 0 8px; overflow-wrap: anywhere; }
  dialog p { margin: 0 0 12px; font-size: 14px; line-height: 1.45; }
  dialog label { display: block; font-size: 13px; color: var(--muted); margin-bottom: 4px; }
  dialog input { width: 100%; box-sizing: border-box; font: inherit; padding: 6px 8px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface2); color: var(--text); }
  dialog input[aria-invalid="true"] { border-color: var(--danger); }
  .row { margin-bottom: 8px; }
  .row input { width: 110px; }
  .quick { display: flex; gap: 8px; margin-bottom: 12px; }
  .buttons { display: flex; gap: 10px; justify-content: flex-end; margin-top: 12px; }
  @media (max-width: 640px) { .controls input[type="search"] { min-width: 0; width: 100%; } .controls label { flex: 1 1 140px; } }
</style>
