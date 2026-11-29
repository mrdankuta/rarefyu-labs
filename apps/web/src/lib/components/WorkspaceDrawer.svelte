<script lang="ts">
  import { onMount } from "svelte";
  import DestroyWorkspace from "./DestroyWorkspace.svelte";
  import ExtendWorkspace from "./ExtendWorkspace.svelte";
  import { ADMIN_CHANGED } from "$lib/admin-actions";
  import { fmtDuration, fmtExpiry, ownerLabel, type AdminRow } from "$lib/admin-table";
  import { cpuMeter, createPoller, detailDelay, fetchDetail, fmtAgo, fmtBytes, fmtPercent, meter, submissionLabel, type AdminDetail } from "$lib/admin-detail";

  // The workspace detail drawer (#75). It sits beside the table (a non-modal panel: the table keeps polling and stays
  // usable), moves focus in on open, closes on ESC or its button, and the table puts focus back on the row.
  // Everything shown is text: nothing from the server is ever rendered as HTML. Stats and the rest refresh every ~5 s
  // while the drawer is open ONLY: one request at a time, paused while the tab is hidden, aborted on close.
  let { row, onclose }: { row: AdminRow; onclose: () => void } = $props();

  let detail = $state<AdminDetail | null>(null);
  let error = $state<string | null>(null);
  let missing = $state(false);
  let sessionLost = $state<"signin" | "forbidden" | null>(null);
  let heading: HTMLHeadingElement | undefined = $state();

  // Shown at once from the table row; replaced by the detail's own copy as soon as it loads.
  const w = $derived(detail?.workspace ?? row);
  const ended = $derived(!!w.endedAt || w.status === "destroyed");
  const id = $derived(row.id);

  let minDelay = 0; // Retry-After from a 429: the next poll waits at least this long
  const poller = createPoller(async (signal) => {
    const r = await fetchDetail(id, signal);
    if (r.kind === "ok") { minDelay = 0; detail = r.detail; error = null; missing = false; return "ok"; }
    if (r.kind === "limited") { minDelay = r.retryAfterSec * 1000; error = `Too many requests. Showing the last data; retrying in ${r.retryAfterSec} s.`; return "error"; }
    if (r.kind === "aborted") return "stop";
    if (r.kind === "signin") { sessionLost = "signin"; location.assign("/sign-in?next=%2Fadmin"); return "stop"; }
    if (r.kind === "forbidden") { sessionLost = "forbidden"; return "stop"; }
    if (r.kind === "missing") { missing = true; return "stop"; } // cleared by an API restart: nothing more to poll
    if (r.kind !== "error") return "stop";
    error = `Could not refresh (${r.message}). Showing the last data; retrying.`;
    return "error";
  }, (failures) => Math.max(detailDelay(failures), minDelay));

  onMount(() => {
    heading?.focus();
    const vis = () => (document.hidden ? poller.pause() : poller.resume());
    document.addEventListener("visibilitychange", vis);
    poller.start({ paused: document.hidden });
    return () => { document.removeEventListener("visibilitychange", vis); poller.stop(); };
  });

  function onKey(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if ((e.target as Element | null)?.closest?.("dialog[open]")) return; // ESC inside the destroy confirm closes only that
    e.preventDefault();
    onclose();
  }
  // After this workspace is destroyed from here, refresh straight away instead of waiting for the next tick.
  const refresh = () => { if (!sessionLost && !missing && !document.hidden) poller.start(); };
  onMount(() => { document.addEventListener(ADMIN_CHANGED, refresh); return () => document.removeEventListener(ADMIN_CHANGED, refresh); });

  const clock = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); };
  const cpu = $derived(detail?.stats ? cpuMeter(detail.stats.cpuPercent) : null);
  const mem = $derived(detail?.stats ? meter(detail.stats.memoryUsedBytes, detail.stats.memoryLimitBytes) : null);
</script>

<div class="drawer" role="dialog" aria-modal="false" tabindex="-1" aria-labelledby="wd-title" onkeydown={onKey} data-testid="admin-drawer" data-id={id}>
  <header>
    <h3 id="wd-title" tabindex="-1" bind:this={heading} data-testid="admin-drawer-title">Workspace <code title={id}>{id.slice(0, 8)}</code></h3>
    <button type="button" class="close" onclick={onclose} aria-label="Close workspace details" data-testid="admin-drawer-close">Close ✕</button>
  </header>

  <div class="body" aria-live="polite" aria-busy={!detail && !missing}>
    {#if missing}
      <p class="banner" role="alert" data-testid="admin-drawer-missing">This server no longer has a record of this workspace (the API may have restarted). Close the drawer; the table will refresh.</p>
    {/if}
    {#if sessionLost === "forbidden"}
      <p class="banner fatal" role="alert">This account is no longer allowed to see this page.</p>
    {:else if sessionLost === "signin"}
      <p class="banner fatal" role="alert">Your session ended. <a href="/sign-in?next=%2Fadmin">Sign in</a></p>
    {/if}
    {#if error}<p class="banner" role="alert" data-testid="admin-drawer-error">{error}</p>{/if}

    <section aria-labelledby="wd-fields">
      <h4 id="wd-fields">Details</h4>
      <dl class="kv" data-testid="admin-drawer-fields">
        <dt>Status</dt><dd><span class={`pill s-${w.status}`}>{w.status}</span>{#if w.lostReason}<span class="warn"> {w.lostReason}</span>{/if}</dd>
        <dt>Workspace</dt><dd><code>{w.id}</code></dd>
        <dt>Owner</dt><dd>{ownerLabel(w.owner)}</dd>
        <dt>Seat</dt><dd>{w.seat ? (w.seat.label ?? w.seat.id.slice(0, 8)) : "—"}</dd>
        <dt>Lesson</dt><dd>{w.lessonId ?? "—"}</dd>
        <dt>Lab</dt><dd>{w.labId}</dd>
        <dt>Age</dt><dd>{fmtDuration(w.ageSec)}</dd>
        <dt>Expires</dt><dd>{w.endedAt ? "ended" : fmtExpiry(w.expiresInSec)}</dd>
        <dt>Idle</dt><dd>{fmtDuration(w.idleSec)}</dd>
        {#if w.endedAt}<dt>Ended</dt><dd>{clock(w.endedAt)}</dd>{/if}
      </dl>
    </section>

    <section aria-labelledby="wd-stats">
      <h4 id="wd-stats">Container</h4>
      {#if !detail}
        <p class="muted" data-testid="admin-drawer-stats-loading">Loading…</p>
      {:else if !detail.stats}
        <p class="muted" data-testid="admin-drawer-stats-unavailable">Stats unavailable{ended ? " (the workspace has ended)" : w.status !== "active" ? ` (the workspace is ${w.status})` : " (this backend does not report them, or the engine did not answer in time)"}. Everything else on this page is still current.</p>
      {:else}
        <div class="stats" data-testid="admin-drawer-stats">
          <div class="stat">
            <span class="lbl" id="wd-cpu">CPU</span>
            {#if cpu}<div class="meter" role="meter" aria-labelledby="wd-cpu" aria-valuemin="0" aria-valuemax="100" aria-valuenow={cpu.pct} aria-valuetext={`${fmtPercent(detail.stats.cpuPercent)} of one core`}><div class={`fill ${cpu.level}`} style:width={`${cpu.pct}%`}></div></div>{/if}
            <span class="val">{detail.stats.cpuPercent === null ? "not reported" : `${fmtPercent(detail.stats.cpuPercent)} of one core`}{#if cpu && cpu.level !== "ok"} · {cpu.level}{/if}</span>
          </div>
          <div class="stat">
            <span class="lbl" id="wd-mem">Memory</span>
            {#if mem}<div class="meter" role="meter" aria-labelledby="wd-mem" aria-valuemin="0" aria-valuemax="100" aria-valuenow={mem.pct} aria-valuetext={`${fmtBytes(detail.stats.memoryUsedBytes)} of ${fmtBytes(detail.stats.memoryLimitBytes)}`}><div class={`fill ${mem.level}`} style:width={`${mem.pct}%`}></div></div>{/if}
            <span class="val">{detail.stats.memoryUsedBytes === null ? "not reported" : `${fmtBytes(detail.stats.memoryUsedBytes)} of ${fmtBytes(detail.stats.memoryLimitBytes)}${mem ? ` (${mem.pct}%)` : ""}`}{#if mem && mem.level !== "ok"} · {mem.level}{/if}</span>
          </div>
          <dl class="kv small">
            <dt>Processes</dt><dd>{detail.stats.pids ?? "not reported"}</dd>
            <dt>Uptime</dt><dd>{detail.stats.uptimeSeconds === null ? "not reported" : fmtDuration(detail.stats.uptimeSeconds)}</dd>
          </dl>
        </div>
      {/if}
    </section>

    <section aria-labelledby="wd-seen">
      <h4 id="wd-seen">Heartbeat and preview</h4>
      {#if detail}
        <dl class="kv" data-testid="admin-drawer-seen">
          <dt>Last heartbeat</dt><dd>{clock(detail.heartbeat.lastSeenAt)} ({fmtAgo(detail.heartbeat.agoSec)})</dd>
          <dt>Preview</dt><dd>{detail.preview.active ? "seen starting or ready in the last 5 minutes" : detail.preview.lastSeen ? `last seen ${detail.preview.lastSeen.state} ${fmtAgo(detail.preview.lastSeen.agoSec)}` : "not seen"}</dd>
          <dt>Agent server</dt><dd>{w.agentActive ? "started by this API" : "not started"}</dd>
        </dl>
      {:else}<p class="muted">Loading…</p>{/if}
    </section>

    <section aria-labelledby="wd-checks">
      <h4 id="wd-checks">Checks and submissions</h4>
      {#if !detail}<p class="muted">Loading…</p>
      {:else}
        <p class="note">Outcomes only: no source code, files or check output are shown here.</p>
        <h5>Check attempts</h5>
        {#if detail.checks.length === 0}<p class="muted" data-testid="admin-drawer-no-checks">None yet.</p>
        {:else}<ul class="list" data-testid="admin-drawer-checks">
          {#each detail.checks as c}<li><span class="t">{clock(c.at)}</span> <span class="what">{c.lessonId} / {c.step}</span> <span class={`res ${c.pass ? "pass" : "fail"}`}>{c.pass ? "passed" : `failed (${c.failures} ${c.failures === 1 ? "hint" : "hints"})`}</span></li>{/each}
        </ul>{/if}
        <h5>Submissions</h5>
        {#if detail.submissions.length === 0}<p class="muted" data-testid="admin-drawer-no-subs">None yet.</p>
        {:else}<ul class="list" data-testid="admin-drawer-subs">
          {#each detail.submissions as s}<li><span class="t">{clock(s.at)}</span> <span class="what">{s.lessonId} / {s.step}</span> <span class={`res ${s.status === "passed" ? "pass" : "fail"}`}>{submissionLabel(s.status)}</span></li>{/each}
        </ul>{/if}
      {/if}
    </section>

    <section aria-labelledby="wd-audit">
      <h4 id="wd-audit">Agent audit (last {detail?.agentAudit.length ?? 0}, redacted)</h4>
      {#if !detail}<p class="muted">Loading…</p>
      {:else if detail.agentAudit.length === 0}<p class="muted" data-testid="admin-drawer-no-audit">No agent tool calls recorded.</p>
      {:else}
        <ol class="audit" data-testid="admin-drawer-audit">
          {#each detail.agentAudit as a (a.seq)}<li><span class="tool">{a.tool}</span> <span class={`dec d-${a.decision}`}>{a.decision}</span> <span class="ms">{a.ms} ms</span>{#if a.summary}<span class="sum">{a.summary}</span>{/if}</li>{/each}
        </ol>
      {/if}
    </section>

    <!-- ACTIONS SLOT (#75/#77): drawer actions live here. Extend sits next to Destroy (#77); pause and reconcile are host-wide, so they live in the page's Host actions card. -->
    <section class="actions" aria-labelledby="wd-actions" data-testid="admin-drawer-actions">
      <h4 id="wd-actions">Actions</h4>
      <div class="action-row">
        {#if !ended}
          <ExtendWorkspace id={w.id} owner={ownerLabel(w.owner)} />
          <DestroyWorkspace id={w.id} owner={ownerLabel(w.owner)} lesson={w.lessonId} />
        {:else}
          <p class="muted">This workspace has ended; no actions are available.</p>
        {/if}
      </div>
    </section>
  </div>
</div>

<style>
  .drawer { position: fixed; top: 0; right: 0; bottom: 0; width: min(440px, 100vw); z-index: 20; display: flex; flex-direction: column; background: var(--surface); border-left: 1px solid var(--border); box-shadow: -8px 0 24px rgba(0, 0, 0, 0.18); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border-bottom: 1px solid var(--border); background: var(--surface2); }
  h3 { font-family: var(--display); font-size: 16px; margin: 0; outline: none; }
  h3:focus-visible { outline: 2px solid var(--ring); outline-offset: 3px; border-radius: 4px; }
  h4 { font-family: var(--display); font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 8px; }
  h5 { font-size: 12px; margin: 10px 0 4px; color: var(--muted); font-weight: 600; }
  .close { font: inherit; font-size: 13px; color: var(--text); background: none; border: 1px solid var(--border); border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  .close:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .body { overflow-y: auto; padding: 14px 16px 28px; display: grid; gap: 18px; align-content: start; font-size: 13px; }
  section { min-width: 0; }
  code { font-family: var(--mono); font-size: 12px; overflow-wrap: anywhere; }
  .kv { display: grid; grid-template-columns: max-content 1fr; gap: 4px 14px; margin: 0; }
  .kv dt { color: var(--muted); }
  .kv dd { margin: 0; overflow-wrap: anywhere; }
  .kv.small { margin-top: 10px; }
  .muted, .note { color: var(--muted); margin: 0; }
  .note { font-size: 12px; margin-bottom: 4px; }
  .warn { color: var(--warn); }
  .banner { margin: 0; padding: 8px 12px; border: 1px solid var(--border); border-left: 3px solid var(--warn); background: var(--surface2); border-radius: 6px; }
  .banner.fatal { border-left-color: var(--danger); }
  .banner a { color: var(--link); }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 99px; font-size: 12px; background: var(--accent-soft); }
  .pill.s-active { background: var(--ok-soft); color: var(--ok-text); }
  .pill.s-lost { background: var(--danger-soft); color: var(--danger); }
  .pill.s-destroyed, .pill.s-sleeping { background: var(--term-btn); color: var(--muted); }
  .stats { display: grid; gap: 10px; }
  .stat { display: grid; gap: 4px; }
  .lbl { font-weight: 600; }
  .val { color: var(--muted); font-variant-numeric: tabular-nums; }
  .meter { height: 8px; border-radius: 99px; background: var(--term-btn); overflow: hidden; border: 1px solid var(--border); }
  .fill { height: 100%; background: var(--ok); }
  .fill.high { background: var(--warn); }
  .fill.critical { background: var(--danger); }
  .list, .audit { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
  .list li { display: flex; flex-wrap: wrap; gap: 4px 10px; }
  .t { color: var(--faint); font-variant-numeric: tabular-nums; }
  .what { overflow-wrap: anywhere; }
  .res.pass { color: var(--ok-text); }
  .res.fail { color: var(--danger); }
  .audit li { display: flex; flex-wrap: wrap; gap: 2px 8px; padding: 4px 0; border-top: 1px solid var(--border); }
  .audit li:first-child { border-top: 0; }
  .tool { font-family: var(--mono); font-size: 12px; }
  .dec { font-size: 12px; } .d-blocked, .d-denied { color: var(--danger); }
  .ms { color: var(--faint); font-size: 12px; }
  .sum { flex-basis: 100%; font-family: var(--mono); font-size: 11px; color: var(--muted); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .action-row { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
