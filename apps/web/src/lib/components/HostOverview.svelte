<script lang="ts">
  import { onMount } from "svelte";
  import { ADMIN_CHANGED } from "$lib/admin-actions";
  import { signInUrl } from "$lib/admin-gate";
  import { outcomeFromStatus, startPoller, type PollOutcome } from "$lib/poller";
  import {
    bootLevel, failureLevel, formatBytes, formatLoad, formatPct, formatSeconds, headroomLevel, LEVEL_WORD, loadLevel, memLevel,
    parseOverview, staleAgoLabel, updatedLabel, type Level, type Overview,
  } from "$lib/host-overview";

  // The admin top bar (#73): counts and numbers from GET /api/dash/overview, polled via the shared poller (#73).
  let ov = $state<Overview | null>(null);
  let updatedAt = $state<string | null>(null);
  let problem = $state<"" | "rate" | "error" | "forbidden">("");
  let waitSec = $state(0);
  let now = $state(Date.now());

  onMount(() => {
    const poller = startPoller({
      phaseMs: 2500, // the workspace table polls on the same 5 s beat: interleave, do not burst
      run: async (signal): Promise<PollOutcome> => {
        const res = await fetch("/api/dash/overview", { signal, cache: "no-store", headers: { accept: "application/json" }, redirect: "manual" });
        const out = outcomeFromStatus(res.status, res.headers.get("retry-after"));
        if (out.kind !== "ok") return out;
        const parsed = parseOverview(await res.json().catch(() => null));
        if (!parsed) return { kind: "error" };
        ov = parsed;
        const ts = Date.now();
        updatedAt = new Date(ts).toISOString();
        now = ts;
        return out;
      },
      onOutcome: (o) => {
        if (o.kind === "auth") {
          if (o.status === 401) {
            window.dispatchEvent(new Event("admin:signing-out")); // stop sibling pollers too so only one redirect fires
            location.assign(signInUrl("/admin"));
            return;
          }
          problem = "forbidden";
          waitSec = 0;
          return;
        }
        problem = o.kind === "rate" ? "rate" : o.kind === "error" ? "error" : "";
        waitSec = o.kind === "rate" ? (o.retryAfterSec ?? 10) : 0;
        if (problem !== "") now = Date.now();
      },
    });
    const ageTick = setInterval(() => {
      if (problem !== "" && !document.hidden) now = Date.now();
    }, 1000);
    const onChanged = () => poller.pollNow();
    const quiet = () => poller.stop(); // the page is signing out; its own redirect wins
    document.addEventListener(ADMIN_CHANGED, onChanged);
    window.addEventListener("admin:signing-out", quiet);
    return () => {
      document.removeEventListener(ADMIN_CHANGED, onChanged);
      window.removeEventListener("admin:signing-out", quiet);
      clearInterval(ageTick);
      poller.stop();
    };
  });

  const cls = (l: Level) => `lvl-${l}`;
  const word = (l: Level) => LEVEL_WORD[l];
  const w = $derived(ov?.workspaces);
  const h = $derived(ov?.host);
  const p = $derived(ov?.provisioning);
  const s = $derived(ov?.seats);
  const hrLevel = $derived<Level>(w ? headroomLevel(w.headroomPct, w.cap) : "unknown");
  const ldLevel = $derived<Level>(h ? loadLevel(h.load[0], h.cpus) : "unknown");
  const mmLevel = $derived<Level>(h ? memLevel(h.memAvailableBytes, h.memTotalBytes) : "unknown");
  const bLevel = $derived<Level>(p ? bootLevel(p.bootP95Ms) : "unknown");
  const fLevel = $derived<Level>(p ? failureLevel(p.ok, p.failed) : "unknown");
  const stamp = $derived(
    problem
      ? (updatedAt ? staleAgoLabel(updatedAt, now) : "Unavailable")
      : (updatedLabel(updatedAt) ?? "Loading…"),
  );
</script>

<section class="ov" class:stale={problem !== "" && ov !== null} aria-label="Host overview" data-testid="host-overview" data-state={ov ? (problem ? "stale" : "ready") : (problem ? "error" : "loading")}>
  <div class="head">
    <h2>Host</h2>
    <span class="badges">
      {#if ov?.creation.paused}<span class="badge crit" data-testid="badge-paused"><span aria-hidden="true">⏸</span> New workspaces paused</span>{/if}
      {#if ov?.creation.diskLow}<span class="badge crit" data-testid="badge-disk-low"><span aria-hidden="true">▲</span> Disk low: creation refused</span>{/if}
      {#if problem === "forbidden"}<span class="badge crit" data-testid="badge-stale">Access revoked: not an admin</span>
      {:else if problem === "rate"}<span class="badge warn" data-testid="badge-stale">Slowed down: retrying in about {waitSec} s</span>
      {:else if problem === "error"}<span class="badge warn" data-testid="badge-stale">Out of date: can't reach the server</span>{/if}
    </span>
    <span class="stamp muted" data-testid="overview-updated">{stamp}</span>
  </div>

  <dl class="grid">
    <div class="tile" data-testid="tile-workspaces">
      <dt>Workspaces</dt>
      <dd class="val">{w ? `${w.running} of ${w.cap}` : "–"} <span class="unit">running</span></dd>
      <dd class="sub">{w ? `${w.creating} starting · ${w.active} active · ${w.sleeping} asleep` : " "}</dd>
    </div>
    <div class="tile {cls(hrLevel)}" data-testid="tile-headroom">
      <dt>Headroom</dt>
      <dd class="val">{w ? formatPct(w.headroomPct) : "–"} {#if word(hrLevel)}<span class="lvl">{word(hrLevel)}</span>{/if}</dd>
      <dd class="sub">{w ? `${w.headroom} free slot${w.headroom === 1 ? "" : "s"}` : " "}</dd>
    </div>
    <div class="tile {cls(ldLevel)}" data-testid="tile-load">
      <dt>Load (1 / 5 / 15 min)</dt>
      <dd class="val">{h ? `${formatLoad(h.load[0])} / ${formatLoad(h.load[1])} / ${formatLoad(h.load[2])}` : "–"} {#if word(ldLevel)}<span class="lvl">{word(ldLevel)}</span>{/if}</dd>
      <dd class="sub">{h ? (h.cpus > 0 ? `${h.cpus} CPU${h.cpus === 1 ? "" : "s"}` : "CPUs unknown") : " "}</dd>
    </div>
    <div class="tile {cls(mmLevel)}" data-testid="tile-memory">
      <dt>Memory available</dt>
      <dd class="val">{h ? formatBytes(h.memAvailableBytes) : "–"} {#if word(mmLevel)}<span class="lvl">{word(mmLevel)}</span>{/if}</dd>
      <dd class="sub">{h ? (h.memTotalBytes === null ? "not reported by this host" : `of ${formatBytes(h.memTotalBytes)}`) : " "}</dd>
    </div>
    <div class="tile" data-testid="tile-disk">
      <dt>Snapshots</dt>
      <dd class="val">{ov ? formatBytes(ov.snapshots.bytes) : "–"}</dd>
      <dd class="sub">{ov && h ? `${formatBytes(h.freeDiskBytes)} free on disk${ov.snapshots.truncated ? " · partial count" : ""}` : " "}</dd>
    </div>
    <div class="tile {cls(fLevel)}" data-testid="tile-provisioning">
      <dt>Provisioning</dt>
      <dd class="val">{p ? `${p.ok} ok · ${p.failed} failed` : "–"} {#if p && p.failed > 0}<span class="lvl">{word(fLevel)}</span>{/if}</dd>
      <dd class="sub">{p ? "since API start" : " "}</dd>
    </div>
    <div class="tile {cls(bLevel)}" data-testid="tile-boot">
      <dt>Boot time</dt>
      <dd class="val">{p ? `p50 ${formatSeconds(p.bootP50Ms)} · p95 ${formatSeconds(p.bootP95Ms)}` : "–"} {#if word(bLevel) && bLevel !== "ok"}<span class="lvl">{word(bLevel)}</span>{/if}</dd>
      <dd class="sub">{p ? `last ${p.bootSamples} start${p.bootSamples === 1 ? "" : "s"}` : " "}</dd>
    </div>
    <div class="tile" data-testid="tile-seats">
      <dt>Seats</dt>
      <dd class="val">{ov ? (s ? `${s.inUse} in use of ${s.total}` : "unavailable") : "–"}</dd>
      <dd class="sub">{s ? `${s.active} active · ${s.expired} expired · ${s.revoked} revoked` : " "}</dd>
    </div>
  </dl>
</section>

<style>
  .ov { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin-bottom: 20px; }
  .ov.stale .grid { opacity: .6; }
  .head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: 10px; }
  h2 { font-family: var(--display); font-size: 15px; margin: 0; }
  .badges { display: flex; flex-wrap: wrap; gap: 6px; }
  .stamp { margin-left: auto; font-size: 12px; font-variant-numeric: tabular-nums; min-width: 9ch; text-align: right; }
  .muted { color: var(--muted); }
  .badge { font-size: 12px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; }
  .badge.crit { color: var(--danger); background: var(--danger-soft); }
  .badge.warn { color: var(--warn); }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; margin: 0; }
  .tile { background: var(--surface2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; min-height: 76px; border-left-width: 4px; }
  .tile dt { font-size: 12px; color: var(--muted); }
  .tile dd { margin: 0; }
  .val { font-size: 16px; font-weight: 600; font-variant-numeric: tabular-nums; margin-top: 2px !important; overflow-wrap: anywhere; }
  .unit { font-size: 12px; font-weight: 400; color: var(--muted); }
  .sub { font-size: 12px; color: var(--muted); min-height: 1.3em; margin-top: 2px !important; font-variant-numeric: tabular-nums; }
  .lvl { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .03em; padding: 1px 6px; border-radius: 4px; border: 1px solid currentColor; vertical-align: 2px; }
  .lvl-warn { border-left-color: var(--warn); }
  .lvl-warn .lvl { color: var(--warn); }
  .lvl-crit { border-left-color: var(--danger); }
  .lvl-crit .lvl { color: var(--danger); }
  .lvl-ok .lvl { color: var(--ok-text); }
  @media (max-width: 480px) { .grid { grid-template-columns: 1fr 1fr; } .tile { min-height: 84px; } .stamp { margin-left: 0; } }
</style>
