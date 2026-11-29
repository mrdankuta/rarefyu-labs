<script lang="ts">
  import { onMount } from "svelte";
  import { actorLabel, ADMIN_CHANGED, relTime, resultLabel, type AuditResponse, type AuditRow } from "$lib/admin-actions";

  // Admin audit log panel (#76): the newest admin actions, fetched from the session-only /api/dash/audit. Collapsed by
  // default (it is a reference, not the page's main job); fetched when opened, refetched after any admin action, and
  // never polled in the background. Older entries load on demand through the server's cursor.
  let open = $state(false);
  let rows = $state<AuditRow[]>([]);
  let next = $state<string | null>(null);
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let loading = $state(false);
  let now = $state(Date.now());
  let seq = 0;

  async function load(more = false) {
    const mine = ++seq;
    loading = true;
    try {
      const q = new URLSearchParams({ limit: "25" });
      if (more && next) q.set("before", next);
      const res = await fetch(`/api/dash/audit?${q}`, { headers: { accept: "application/json" }, cache: "no-store" });
      if (mine !== seq) return;
      if (res.status === 401) { location.assign("/sign-in?next=%2Fadmin"); return; }
      if (!res.ok) throw new Error(res.status === 403 ? "this account is not allowed to read the audit log" : res.status === 429 ? "too many requests, try again shortly" : `the server answered ${res.status}`);
      const body = (await res.json()) as AuditResponse;
      rows = more ? [...rows, ...body.entries] : body.entries;
      next = body.next;
      error = null;
      loaded = true;
      now = Date.now();
    } catch (e) {
      if (mine !== seq) return;
      error = `Could not load the audit log (${(e as Error).message}).`;
    } finally {
      if (mine === seq) loading = false;
    }
  }

  const toggle = (e: Event) => {
    open = (e.currentTarget as HTMLDetailsElement).open;
    if (open) load();
  };

  onMount(() => {
    const changed = () => { if (open) load(); };
    document.addEventListener(ADMIN_CHANGED, changed);
    const tick = setInterval(() => { now = Date.now(); }, 30_000); // keeps "5 min ago" honest while open; no network
    return () => { document.removeEventListener(ADMIN_CHANGED, changed); clearInterval(tick); seq++; };
  });

  const absolute = (iso: string) => { const d = new Date(iso); return Number.isNaN(+d) ? iso : d.toLocaleString([], { dateStyle: "medium", timeStyle: "medium" }); };
</script>

<details class="audit" ontoggle={toggle} data-testid="admin-audit">
  <summary data-testid="admin-audit-toggle">Audit log</summary>
  {#if error}<p class="banner" role="alert" data-testid="admin-audit-error">{error}</p>{/if}
  <div class="scroll">
    <table data-testid="admin-audit-table">
      <caption class="sr">Recent administrator actions, newest first</caption>
      <thead><tr><th scope="col">When</th><th scope="col">Who</th><th scope="col">Action</th><th scope="col">Workspace</th><th scope="col">Result</th></tr></thead>
      <tbody>
        {#if !loaded && !error}
          <tr><td colspan="5" class="state">Loading…</td></tr>
        {:else if loaded && rows.length === 0}
          <tr><td colspan="5" class="state" data-testid="admin-audit-empty">No admin actions recorded yet.</td></tr>
        {:else}
          {#each rows as e (e.id)}
            <tr data-testid="admin-audit-row" data-action={e.action} data-workspace={e.workspaceId ?? ""}>
              <td title={absolute(e.at)}><time datetime={e.at}>{relTime(e.at, now)}</time></td>
              <td title={e.actor}>{actorLabel(e)}</td>
              <td>{e.action}</td>
              <td title={e.workspaceId ?? ""}>{#if e.workspaceId}<code>{e.workspaceId.slice(0, 8)}</code>{:else}—{/if}</td>
              <td>{resultLabel(e.detail)}</td>
            </tr>
          {/each}
        {/if}
      </tbody>
    </table>
  </div>
  {#if next}<button type="button" class="more" onclick={() => load(true)} disabled={loading} data-testid="admin-audit-more">Show older</button>{/if}
</details>

<style>
  .audit { border: 1px solid var(--border); border-radius: 8px; background: var(--surface); padding: 0 14px; }
  summary { cursor: pointer; padding: 10px 0; font-family: var(--display); font-size: 15px; }
  summary:focus-visible, .more:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
  .audit[open] summary { border-bottom: 1px solid var(--border); margin-bottom: 10px; }
  .scroll { overflow-x: auto; margin-bottom: 12px; }
  table { width: 100%; min-width: 560px; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; padding: 6px 10px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); border-bottom: 1px solid var(--border); }
  td { padding: 6px 10px; border-top: 1px solid var(--border); vertical-align: top; overflow-wrap: anywhere; }
  tbody tr:first-child td { border-top: 0; }
  td.state { text-align: center; color: var(--muted); padding: 18px 10px; }
  code { font-family: var(--mono); font-size: 12px; }
  .banner { margin: 0 0 10px; padding: 8px 12px; border: 1px solid var(--border); border-left: 3px solid var(--warn); border-radius: 6px; font-size: 13px; }
  .more { margin: 0 0 12px; color: var(--link); background: none; border: 1px solid var(--border); border-radius: 6px; padding: 4px 12px; font: inherit; cursor: pointer; }
  .more:disabled { opacity: .5; }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
