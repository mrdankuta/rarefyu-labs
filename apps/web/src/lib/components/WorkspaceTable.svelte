<script lang="ts">
  import { onMount } from "svelte";
  import DestroyWorkspace from "./DestroyWorkspace.svelte";
  import WorkspaceDrawer from "./WorkspaceDrawer.svelte";
  import ExtendWorkspace from "./ExtendWorkspace.svelte";
  import { ADMIN_CHANGED } from "$lib/admin-actions";
  import { signInUrl } from "$lib/admin-gate";
  import { outcomeFromStatus, startPoller, type PollOutcome } from "$lib/poller";
  import {
    ariaSort, buildQuery, DEFAULT_VIEW, fmtDuration, fmtExpiry, nextSort, ownerLabel, PAGE_SIZE, STATUS_OPTIONS,
    type AdminListResponse, type AdminRow, type SortKey, type View,
  } from "$lib/admin-table";

  // The admin workspace table (#72). Rendered only inside /admin, after the server-side gate passed; it fetches the
  // session-only /api/dash/workspaces with the browser's cookie through the shared poller (#73).
  let view = $state<View>({ ...DEFAULT_VIEW });
  let data = $state<AdminListResponse | null>(null);
  let error = $state<string | null>(null);
  let sessionLost = $state(false);
  let loaded = $state(false);
  let updatedAt = $state<number | null>(null);

  // Detail drawer (#75): the selected row's id; the row object is looked up fresh so the drawer's header tracks polls.
  let selectedId = $state<string | null>(null);
  let lastRow: AdminRow | undefined;
  const selected = $derived(selectedId ? (data?.workspaces.find((w) => w.id === selectedId) ?? lastRow ?? null) : null);
  $effect(() => { if (selected) lastRow = selected; });
  let tableEl: HTMLTableElement | undefined = $state();
  function openRow(id: string) { selectedId = id; }
  function closeDrawer() {
    const id = selectedId;
    selectedId = null;
    queueMicrotask(() => {
      const r = id ? tableEl?.querySelector<HTMLElement>(`tr[data-id="${CSS.escape(id)}"]`) : null;
      (r ?? tableEl?.closest("section")?.querySelector<HTMLElement>("h2"))?.focus(); // row gone (filtered/destroyed): the heading keeps focus in a sane place
    });
  }
  function rowKey(e: KeyboardEvent, id: string) {
    if (e.target !== e.currentTarget) return; // Enter on the Destroy button is the button's, not the row's
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openRow(id); }
  }
  function rowClick(e: MouseEvent, id: string) {
    if ((e.target as Element).closest("button, a, dialog")) return;
    openRow(id);
  }

  let debounce: ReturnType<typeof setTimeout> | undefined;
  let poller: ReturnType<typeof startPoller> | undefined;

  function change(next: Partial<View>, immediate = true) {
    view = { ...view, offset: 0, ...next };
    clearTimeout(debounce);
    if (immediate) poller?.pollNow();
    else debounce = setTimeout(() => poller?.pollNow(), 300);
  }
  const sortBy = (k: SortKey) => { view = nextSort(view, k); poller?.pollNow(); };
  const page = (delta: number) => { view = { ...view, offset: Math.max(0, view.offset + delta * PAGE_SIZE) }; poller?.pollNow(); };

  onMount(() => {
    const p = (poller = startPoller({
      run: async (signal): Promise<PollOutcome> => {
        const res = await fetch(`/api/dash/workspaces?${buildQuery(view)}`, { signal, headers: { accept: "application/json" }, cache: "no-store", redirect: "manual" });
        const out = outcomeFromStatus(res.status, res.headers.get("retry-after"));
        if (out.kind === "auth" || out.kind === "rate") return out;
        if (!res.ok) return { kind: "error", detail: `The server answered ${res.status}` };
        const body = (await res.json().catch(() => null)) as AdminListResponse | null;
        if (!body) return { kind: "error", detail: "Unreadable response" };
        data = body;
        updatedAt = Date.now();
        loaded = true;
        return { kind: "ok" };
      },
      onOutcome: (o) => {
        if (o.kind === "auth") {
          sessionLost = true;
          if (o.status === 401) {
            window.dispatchEvent(new Event("admin:signing-out")); // stop sibling pollers too so only one redirect fires
            location.assign(signInUrl("/admin"));
            return;
          }
          error = "This account is no longer allowed to see this page.";
          return;
        }
        if (o.kind === "rate") {
          error = `Too many requests. Showing the last data; retrying in about ${o.retryAfterSec ?? 10} s.`;
          loaded = true;
          return;
        }
        if (o.kind === "error") {
          error = `Could not refresh${o.detail ? ` (${o.detail})` : ""}. Showing the last data; retrying.`;
          loaded = true;
          return;
        }
        error = null;
      },
    }));

    const onChanged = () => p.pollNow();
    // The page is signing out (admin:signing-out, +page.svelte): stop polling so a 401 racing the sign-out cannot win the redirect.
    const onSigningOut = () => { clearTimeout(debounce); p.stop(); };

    document.addEventListener(ADMIN_CHANGED, onChanged); // an admin action (destroy) refetches: the table never edits itself
    window.addEventListener("admin:signing-out", onSigningOut);
    return () => {
      document.removeEventListener(ADMIN_CHANGED, onChanged);
      window.removeEventListener("admin:signing-out", onSigningOut);
      clearTimeout(debounce);
      p.stop();
    };
  });

  const COLS: { key: SortKey; label: string; cls?: string }[] = [
    { key: "created", label: "Workspace", cls: "c-id" },
    { key: "status", label: "Status", cls: "c-status" },
    { key: "owner", label: "Owner", cls: "c-owner" },
    { key: "seat", label: "Seat", cls: "c-seat" },
    { key: "lesson", label: "Lesson", cls: "c-lesson" },
    { key: "age", label: "Age", cls: "c-num" },
    { key: "expires", label: "Expires", cls: "c-num" },
    { key: "idle", label: "Idle", cls: "c-num" },
    { key: "activity", label: "Last activity", cls: "c-time" },
  ];
  const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const first = $derived(data && data.total ? data.offset + 1 : 0);
  const last = $derived(data ? data.offset + data.workspaces.length : 0);
</script>

<section class="ws" aria-labelledby="ws-h">
  <div class="head">
    <h2 id="ws-h">Workspaces</h2>
    <p class="meta" data-testid="admin-ws-count">
      {#if data}{data.total} {data.total === 1 ? "workspace" : "workspaces"}{#if data.includeEnded} (recently ended included, last {data.endedCap} kept until restart){/if}{/if}
      {#if updatedAt}<span class="upd">· updated {clock(new Date(updatedAt).toISOString())}</span>{/if}
    </p>
  </div>

  <form class="controls" role="search" aria-label="Filter workspaces" onsubmit={(e) => e.preventDefault()}>
    <label>Search
      <input type="search" placeholder="id, owner email or seat label" value={view.q} oninput={(e) => change({ q: e.currentTarget.value }, false)} data-testid="admin-ws-search" autocomplete="off" />
    </label>
    <label>Status
      <select value={view.status} onchange={(e) => change({ status: e.currentTarget.value })} data-testid="admin-ws-status">
        <option value="">All</option>
        {#each STATUS_OPTIONS as s}<option value={s}>{s}</option>{/each}
      </select>
    </label>
    <label>Lesson
      <select value={view.lesson} onchange={(e) => change({ lesson: e.currentTarget.value })} data-testid="admin-ws-lesson">
        <option value="">All</option>
        {#each data?.facets.lessons ?? [] as l}<option value={l}>{l}</option>{/each}
        {#if view.lesson && !(data?.facets.lessons ?? []).includes(view.lesson)}<option value={view.lesson}>{view.lesson}</option>{/if}
      </select>
    </label>
    <label>Seat
      <select value={view.seat} onchange={(e) => change({ seat: e.currentTarget.value })} data-testid="admin-ws-seat">
        <option value="">All</option>
        {#each data?.facets.seats ?? [] as s}<option value={s.id}>{s.label ?? s.id.slice(0, 8)}</option>{/each}
        {#if view.seat && !(data?.facets.seats ?? []).some((s) => s.id === view.seat)}<option value={view.seat}>{view.seat.slice(0, 8)}</option>{/if}
      </select>
    </label>
    <label class="check"><input type="checkbox" checked={view.includeEnded} onchange={(e) => change({ includeEnded: e.currentTarget.checked })} data-testid="admin-ws-ended" /> Include ended</label>
  </form>

  {#if error}
    <p class="banner" class:fatal={sessionLost} role="alert" data-testid="admin-ws-error">
      {error}
      {#if sessionLost}<a href="/sign-in?next=%2Fadmin">Sign in</a>{/if}
    </p>
  {/if}

  <div class="scroll">
    <table bind:this={tableEl} data-testid="admin-ws-table" aria-busy={!loaded}>
      <caption class="sr">Workspaces, one row each. Column headers are buttons that sort the table.</caption>
      <colgroup><col class="w-id" /><col class="w-status" /><col class="w-owner" /><col class="w-seat" /><col class="w-lesson" /><col class="w-num" /><col class="w-num" /><col class="w-num" /><col class="w-time" /><col class="w-flags" /><col class="w-act" /></colgroup>
      <thead>
        <tr>
          {#each COLS as c}
            <th scope="col" class={c.cls} aria-sort={ariaSort(view, c.key)}>
              <button type="button" onclick={() => sortBy(c.key)} data-testid={`admin-ws-sort-${c.key}`}>
                {c.label}<span class="arrow" aria-hidden="true">{view.sort === c.key ? (view.dir === "asc" ? "▲" : "▼") : ""}</span>
              </button>
            </th>
          {/each}
          <th scope="col" class="c-flags" title="Cheap signals, not probes: P = a preview was seen starting or ready in the last 5 minutes; A = this API has started an agent server for the workspace">Seen</th>
          <th scope="col" class="c-act"><span class="sr">Actions</span></th>
        </tr>
      </thead>
      <tbody>
        {#if !loaded}
          <tr><td colspan="11" class="state" data-testid="admin-ws-loading">Loading workspaces…</td></tr>
        {:else if !data || data.workspaces.length === 0}
          <tr><td colspan="11" class="state" data-testid="admin-ws-empty">
            {view.q || view.status || view.lesson || view.seat ? "No workspaces match these filters." : view.includeEnded ? "No workspaces yet." : "No active workspaces. Tick “Include ended” to see recent ones."}
          </td></tr>
        {:else}
          {#each data.workspaces as w (w.id)}
            <tr data-testid="admin-ws-row" data-id={w.id} data-status={w.status} class:ended={!!w.endedAt} class:selected={w.id === selectedId} tabindex="0" aria-label={`Workspace ${w.id.slice(0, 8)}, ${w.status}. Press Enter for details.`} aria-expanded={w.id === selectedId} onclick={(e) => rowClick(e, w.id)} onkeydown={(e) => rowKey(e, w.id)}>
              <td class="c-id"><code title={w.id}>{w.id.slice(0, 8)}</code><span class="sub" title={w.labId}>{w.labId}</span></td>
              <td class="c-status">
                <span class={`pill s-${w.status}`}>{w.status}</span>
                {#if w.lostReason}<span class="sub warn" title={w.lostReason}>{w.lostReason}</span>{/if}
              </td>
              <td class="c-owner" title={ownerLabel(w.owner)}>{ownerLabel(w.owner)}</td>
              <td class="c-seat" title={w.seat?.label ?? ""}>{w.seat ? (w.seat.label ?? w.seat.id.slice(0, 8)) : "—"}</td>
              <td class="c-lesson" title={w.lessonId ?? ""}>{w.lessonId ?? "—"}</td>
              <td class="c-num">{fmtDuration(w.ageSec)}</td>
              <td class="c-num">{w.endedAt ? "ended" : fmtExpiry(w.expiresInSec)}</td>
              <td class="c-num">{fmtDuration(w.idleSec)}</td>
              <td class="c-time">{w.endedAt ? clock(w.endedAt) + " (ended)" : clock(w.lastSeenAt)}</td>
              <td class="c-flags">
                <span class="dot" class:on={w.previewActive} title={w.previewActive ? "Preview seen starting or ready in the last 5 minutes" : "No preview seen recently"} aria-label={w.previewActive ? "Preview seen recently" : "No preview seen recently"}>P</span>
                <span class="dot" class:on={w.agentActive} title={w.agentActive ? "An agent server was started for this workspace" : "No agent server started"} aria-label={w.agentActive ? "Agent server started" : "No agent server started"}>A</span>
              </td>
              <td class="c-act">{#if !w.endedAt && w.status !== "destroyed"}<ExtendWorkspace id={w.id} owner={ownerLabel(w.owner)} /><DestroyWorkspace id={w.id} owner={ownerLabel(w.owner)} lesson={w.lessonId} />{/if}</td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>

  {#if selected}{#key selected.id}<WorkspaceDrawer row={selected} onclose={closeDrawer} />{/key}{/if}

  {#if data && data.total > PAGE_SIZE}
    <nav class="pager" aria-label="Workspace pages">
      <button type="button" onclick={() => page(-1)} disabled={view.offset === 0}>Previous</button>
      <span>{first}–{last} of {data.total}</span>
      <button type="button" onclick={() => page(1)} disabled={last >= data.total}>Next</button>
    </nav>
  {/if}
</section>

<style>
  .ws { display: grid; gap: 12px; }
  .head { display: flex; align-items: baseline; gap: 16px; flex-wrap: wrap; }
  h2 { font-family: var(--display); font-size: 17px; margin: 0; }
  .meta { margin: 0; color: var(--muted); font-size: 13px; min-height: 1.3em; }
  .upd { font-variant-numeric: tabular-nums; }
  .controls { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
  .controls label { display: grid; gap: 4px; font-size: 12px; color: var(--muted); }
  .controls label.check { display: flex; align-items: center; gap: 6px; padding-bottom: 7px; color: var(--text); font-size: 13px; }
  input[type="search"], select { background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font: inherit; font-size: 13px; min-width: 130px; }
  input[type="search"] { min-width: 230px; }
  input:focus-visible, select:focus-visible, button:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .banner { margin: 0; padding: 8px 12px; border: 1px solid var(--border); border-left: 3px solid var(--warn); background: var(--surface); border-radius: 6px; font-size: 13px; }
  .banner.fatal { border-left-color: var(--danger); }
  .banner a { color: var(--link); margin-left: 8px; }
  .scroll { position: relative; overflow-x: auto; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); }
  table { width: 100%; min-width: 1160px; table-layout: fixed; border-collapse: collapse; font-size: 13px; }
  col.w-id { width: 120px; } col.w-status { width: 110px; } col.w-owner { width: 17%; } col.w-seat { width: 11%; } col.w-lesson { width: 11%; }
  col.w-num { width: 84px; } col.w-time { width: 130px; } col.w-flags { width: 84px; } col.w-act { width: 164px; }
  th { text-align: left; padding: 0; border-bottom: 1px solid var(--border); background: var(--surface2); }
  th button { all: unset; box-sizing: border-box; width: 100%; padding: 9px 10px; cursor: pointer; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); display: flex; gap: 4px; align-items: center; }
  th button:hover { color: var(--text); }
  th button:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  th[aria-sort="ascending"] button, th[aria-sort="descending"] button { color: var(--text); }
  .arrow { font-size: 9px; width: 10px; }
  th.c-flags { padding: 9px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); }
  td { padding: 8px 10px; border-top: 1px solid var(--border); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: top; height: 36px; }
  tbody tr:first-child td { border-top: 0; }
  td.state { text-align: center; color: var(--muted); padding: 28px 10px; white-space: normal; }
  .c-num, .c-time { font-variant-numeric: tabular-nums; }
  code { font-family: var(--mono); font-size: 12px; }
  .sub { display: block; font-size: 11px; color: var(--faint); overflow: hidden; text-overflow: ellipsis; }
  .sub.warn { color: var(--warn); }
  tr.ended td { color: var(--muted); }
  tbody tr[tabindex] { cursor: pointer; }
  tbody tr[tabindex]:hover td { background: var(--surface2); }
  tbody tr.selected td { background: var(--accent-soft); }
  tbody tr[tabindex]:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 99px; font-size: 12px; background: var(--accent-soft); color: var(--text); }
  .pill.s-active { background: var(--ok-soft); color: var(--ok-text); }
  .pill.s-lost { background: var(--danger-soft); color: var(--danger); }
  .pill.s-destroyed, .pill.s-sleeping { background: var(--term-btn); color: var(--muted); }
  .dot { display: inline-grid; place-items: center; width: 20px; height: 20px; margin-right: 4px; border-radius: 50%; font-size: 10px; border: 1px solid var(--border); color: var(--faint); }
  .dot.on { background: var(--ok-soft); color: var(--ok-text); border-color: var(--ok); }
  .pager { display: flex; gap: 12px; align-items: center; font-size: 13px; color: var(--muted); }
  .pager button { color: var(--link); background: none; border: 1px solid var(--border); border-radius: 6px; padding: 4px 12px; font: inherit; cursor: pointer; }
  .pager button:disabled { opacity: .4; cursor: default; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
  @media (max-width: 640px) { input[type="search"] { min-width: 0; width: 100%; } .controls label { flex: 1 1 140px; } }
</style>
