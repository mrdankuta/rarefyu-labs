<script lang="ts">
  import { iconFor } from "$lib/file-icons";
  // The lab's file explorer: VS Code-style tree with drag-to-move, inline create/rename, context menu,
  // multi-select and keyboard control. Pure logic lives in $lib/file-tree; this file is DOM + API calls.
  // The page owns editor tabs and change tracking and is told what happened via onmoved / ondeleted.
  import { tick } from "svelte";
  import { downloadUrl } from "$lib/transfer";
  import {
    baseName, buildRows, isSameOrDescendant, joinPath, nextFocus, normalizeEntryName, parentOf, planMove, remapPath, remapSet, selectClick, targetDirFor,
    type Move, type TreeEntry,
  } from "$lib/file-tree";

  interface Props {
    api: string;
    id: string;
    entries: TreeEntry[];
    truncated?: boolean;
    expanded: Set<string>;
    /** Folder new files and desktop uploads land in. */
    selDir: string;
    openPath: string | null;
    /** Paths changed outside the editor (agent, terminal): shown with a dot. */
    changes?: Record<string, unknown>;
    onopen: (path: string) => void | Promise<void>;
    /** Called right after each successful move so tabs and tracking can follow it. */
    onmoved: (moves: Move[]) => void;
    ondeleted: (paths: string[]) => void;
    onrefresh: () => void | Promise<void>;
    /** True when any open editor under these paths has unsaved edits (shown in the delete confirmation). */
    hasUnsaved?: (paths: string[]) => boolean;
  }
  let {
    api, id, entries, truncated = false, expanded = $bindable(), selDir = $bindable(), openPath, changes = {},
    onopen, onmoved, ondeleted, onrefresh, hasUnsaved = () => false,
  }: Props = $props();

  /** Short status line under the tree (also announced to screen readers). */
  let note = $state("");
  let noteTimer: ReturnType<typeof setTimeout> | null = null;
  function onnotice(msg: string) {
    note = msg;
    if (noteTimer) clearTimeout(noteTimer);
    noteTimer = setTimeout(() => (note = ""), 7000);
  }
  const rows = $derived(buildRows(entries, expanded));
  const byPath = $derived(new Map(entries.map((e) => [e.path, e])));
  const visible = $derived(rows.map((r) => r.e.path));

  let sel = $state<Set<string>>(new Set());
  let anchor = $state<string | null>(null);
  let focused = $state<string | null>(null);
  let treeEl: HTMLDivElement | undefined = $state();
  let ghostEl: HTMLDivElement | undefined = $state();

  const isOpen = (e: TreeEntry) => e.type === "dir" && expanded.has(e.path) && !e.collapsed;
  const tabbable = $derived(focused && visible.includes(focused) ? focused : visible[0] ?? null);

  function expand(p: string, on = true) {
    const n = new Set(expanded);
    if (on) n.add(p); else n.delete(p);
    expanded = n;
  }
  function expandChain(dir: string) {
    const n = new Set(expanded);
    let cur = "";
    for (const seg of dir.split("/").filter(Boolean)) { cur = joinPath(cur, seg); n.add(cur); }
    expanded = n;
  }
  async function focusRow(p: string) {
    focused = p;
    await tick();
    (treeEl?.querySelector(`[data-path="${CSS.escape(p)}"]`) as HTMLElement | null)?.focus();
  }
  function setSelDirFromSel() {
    if (sel.size !== 1) return;
    const p = [...sel][0];
    const e = byPath.get(p);
    if (e) selDir = e.type === "dir" ? e.path : parentOf(e.path);
  }

  // --- selection + click ---
  function onRowClick(ev: MouseEvent, e: TreeEntry) {
    const mods = { ctrl: ev.ctrlKey || ev.metaKey, shift: ev.shiftKey };
    const r = selectClick({ sel, anchor }, e.path, mods, visible);
    sel = r.sel; anchor = r.anchor; focused = e.path;
    if (mods.ctrl || mods.shift) { setSelDirFromSel(); return; }
    if (e.type === "dir") { selDir = e.path; if (!e.collapsed) expand(e.path, !expanded.has(e.path)); }
    else { selDir = parentOf(e.path); void onopen(e.path); }
  }

  // --- keyboard ---
  function onTreeKey(ev: KeyboardEvent) {
    const t = ev.target as HTMLElement;
    if (t.tagName === "INPUT") return;
    const cur = focused && byPath.has(focused) ? focused : null;
    const k = ev.key;
    if (k === "Escape") { if (dragging) cancelDrag(); else if (sel.size > 1) { sel = new Set(cur ? [cur] : []); } return; }
    if (k === "F2") { ev.preventDefault(); const p = cur ?? (sel.size === 1 ? [...sel][0] : null); if (p) startRename(p); return; }
    if (k === "Delete" || (k === "Backspace" && (ev.metaKey || ev.ctrlKey))) {
      ev.preventDefault();
      const p = cur && sel.has(cur) ? [...sel] : cur ? [cur] : [...sel]; // the focused row, or the whole selection when it is part of it
      if (p.length) askDelete(p);
      return;
    }
    if (k === "ContextMenu" || (k === "F10" && ev.shiftKey)) {
      ev.preventDefault();
      if (!cur) return;
      if (!sel.has(cur)) { sel = new Set([cur]); anchor = cur; }
      const rect = (treeEl?.querySelector(`[data-path="${CSS.escape(cur)}"]`) as HTMLElement | null)?.getBoundingClientRect();
      openMenu(rect ? rect.left + 24 : 20, rect ? rect.bottom : 20, cur);
      return;
    }
    if ((k === "a" || k === "A") && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); sel = new Set(visible); return; }
    if (k === " ") {
      ev.preventDefault();
      if (!cur) return;
      const r = selectClick({ sel, anchor }, cur, { ctrl: true }, visible);
      sel = r.sel; anchor = r.anchor;
      return;
    }
    if (ev.altKey || ev.ctrlKey || ev.metaKey) return;
    const a = nextFocus(k, rows, expanded, cur);
    if (!a.focus && !a.expand && !a.collapse && !a.open) return;
    ev.preventDefault();
    if (a.expand) { expand(a.expand); selDir = a.expand; }
    else if (a.collapse) { expand(a.collapse, false); selDir = a.collapse; }
    else if (a.open) { sel = new Set([a.open]); anchor = a.open; selDir = parentOf(a.open); void onopen(a.open); }
    else if (a.focus) {
      if (ev.shiftKey && (k === "ArrowDown" || k === "ArrowUp")) {
        const r = selectClick({ sel, anchor: anchor ?? cur }, a.focus, { shift: true }, visible);
        sel = r.sel; anchor = r.anchor;
      } else { sel = new Set([a.focus]); anchor = a.focus; }
      void focusRow(a.focus);
      setSelDirFromSel();
    }
  }

  // --- drag and drop (inside the tree; desktop uploads fall through to the page) ---
  const DND = "application/x-rfy-paths";
  let dragging = $state<string[] | null>(null);
  let dropDir = $state<string | null>(null);
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let hoverFor = "";
  let lastDir: string | null = null; // dragover fires constantly: plan once per hovered folder
  let lastValid = false;
  const isFiles = (ev: DragEvent) => !!ev.dataTransfer?.types.includes("Files");
  const isInternal = (ev: DragEvent) => !!ev.dataTransfer?.types.includes(DND);
  function clearHover() { if (hoverTimer) clearTimeout(hoverTimer); hoverTimer = null; hoverFor = ""; }
  function cancelDrag() { dragging = null; dropDir = null; lastDir = null; clearHover(); }
  function rowOf(ev: Event): TreeEntry | null {
    const el = (ev.target as HTMLElement | null)?.closest?.("[data-path]") as HTMLElement | null;
    return el ? byPath.get(el.dataset.path ?? "") ?? null : null;
  }
  function onDragStart(ev: DragEvent, e: TreeEntry) {
    if (renaming || creating || !ev.dataTransfer) { ev.preventDefault(); return; }
    let paths = sel.has(e.path) ? [...sel] : [e.path];
    if (!sel.has(e.path)) { sel = new Set([e.path]); anchor = e.path; }
    paths = paths.filter((p) => byPath.has(p));
    dragging = paths; lastDir = null;
    ev.dataTransfer.effectAllowed = "move";
    ev.dataTransfer.setData(DND, JSON.stringify(paths));
    if (ghostEl) {
      ghostEl.textContent = paths.length > 1 ? `${paths.length} items` : baseName(paths[0]);
      ev.dataTransfer.setDragImage(ghostEl, 12, 12);
    }
  }
  function onDragOver(ev: DragEvent) {
    if (isInternal(ev) && dragging) {
      const dir = targetDirFor(rowOf(ev));
      if (dir !== lastDir) { lastDir = dir; 
        // Droppable when something would move, or when the drop should be answered with a refusal message (a name clash).
        // Not droppable: same folder (nothing to do) and a folder into itself (the pointer shows "not allowed").
        const plan = planMove(dragging, dir, entries);
        lastValid = plan.moves.length > 0 || plan.problems.some((p) => !/into itself/.test(p));
      }
      const valid = lastValid;
      if (!valid) { ev.dataTransfer!.dropEffect = "none"; dropDir = null; clearHover(); return; }
      ev.preventDefault();
      ev.dataTransfer!.dropEffect = "move";
      dropDir = dir;
      const row = rowOf(ev);
      // Hover a closed folder for a moment and it opens, like VS Code.
      if (row && row.type === "dir" && !row.collapsed && !expanded.has(row.path)) {
        if (hoverFor !== row.path) { clearHover(); hoverFor = row.path; hoverTimer = setTimeout(() => { expand(row.path); hoverFor = ""; }, 600); }
      } else clearHover();
    } else if (isFiles(ev)) {
      // desktop files: highlight the folder they would land in; the page's drop handler does the upload into selDir
      dropDir = targetDirFor(rowOf(ev));
    }
  }
  function onDragLeave(ev: DragEvent) {
    const to = ev.relatedTarget as Node | null;
    if (!to || !(ev.currentTarget as HTMLElement).contains(to)) { dropDir = null; clearHover(); }
  }
  function onDrop(ev: DragEvent) {
    if (isInternal(ev) && dragging) {
      ev.preventDefault();
      const paths = dragging, dir = targetDirFor(rowOf(ev));
      cancelDrag();
      void doMove(paths, dir);
    } else if (isFiles(ev)) {
      selDir = targetDirFor(rowOf(ev)); // synchronous: the page's drop handler (next in the bubble) reads it
      if (selDir) expand(selDir); // so the uploaded files are visible when they land
      dropDir = null;
    }
  }

  // --- move ---
  let busy = false;
  async function doMove(paths: string[], dir: string) {
    if (busy) return;
    const plan = planMove(paths, dir, entries);
    if (!plan.moves.length) { if (plan.problems.length) onnotice(plan.problems.join("; ")); return; }
    busy = true;
    const done: Move[] = [];
    const problems = [...plan.problems];
    try {
      for (const m of plan.moves) {
        const r = await fetch(`${api}/api/playgrounds/${id}/files/rename`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: m.from, to: m.to }),
        }).catch(() => null);
        if (r?.ok) { done.push(m); onmoved([m]); continue; }
        const msg = r ? ((await r.json().catch(() => ({}))).error as string | undefined) : "network error";
        problems.push(r?.status === 409 ? `“${baseName(m.to)}” already exists there, so it was not moved` : `could not move “${baseName(m.from)}”: ${msg ?? "failed"}`);
      }
    } finally { busy = false; }
    if (done.length) {
      if (dir) expand(dir);
      expanded = remapSet(expanded, done);
      sel = remapSet(sel, done);
      anchor = anchor ? remapPath(anchor, done) : null;
      focused = focused ? remapPath(focused, done) : null;
      if (sel.size === 1) setSelDirFromSel();
      await onrefresh();
    }
    onnotice(problems.length ? problems.join("; ") : `moved ${done.length === 1 ? `“${baseName(done[0].to)}”` : `${done.length} items`} to ${dir || "the workspace root"}`);
  }

  // --- inline create ---
  let creating = $state<{ dir: string; kind: "file" | "folder"; value: string; error: string } | null>(null);
  function targetDir(): string {
    if (sel.size === 1) { const e = byPath.get([...sel][0]); if (e) return e.type === "dir" ? e.path : parentOf(e.path); }
    return selDir;
  }
  export function startCreate(kind: "file" | "folder", dir?: string) {
    const d = dir ?? targetDir();
    renaming = null; menu = null;
    if (d) expandChain(d);
    creating = { dir: d, kind, value: "", error: "" };
  }
  async function commitCreate() {
    const c = creating;
    if (!c) return;
    const norm = normalizeEntryName(c.value);
    if (!norm.ok) { c.error = norm.error; return; }
    const path = joinPath(c.dir, norm.name);
    if (byPath.has(path)) { c.error = `“${baseName(path)}” already exists here`; return; }
    let cur = c.dir;
    for (const seg of norm.name.split("/").slice(0, -1)) {
      cur = joinPath(cur, seg);
      if (byPath.get(cur)?.type === "file") { c.error = `“${seg}” is a file, so it cannot hold anything`; return; }
    }
    const r = await fetch(`${api}/api/playgrounds/${id}/files/${c.kind === "folder" ? "mkdir" : "content"}`, {
      method: c.kind === "folder" ? "POST" : "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(c.kind === "folder" ? { path } : { path, content: "" }),
    }).catch(() => null);
    if (!r?.ok) { c.error = r ? `cannot create: ${((await r.json().catch(() => ({}))).error ?? "failed")}` : "network error"; return; }
    creating = null;
    expandChain(c.kind === "folder" ? path : parentOf(path));
    await onrefresh();
    sel = new Set([path]); anchor = path; focused = path;
    if (c.kind === "file") { selDir = parentOf(path); await onopen(path); } else selDir = path;
  }

  // --- inline rename ---
  let renaming = $state<{ path: string; value: string; error: string } | null>(null);
  function startRename(path: string) {
    if (!byPath.has(path)) return;
    creating = null; menu = null;
    renaming = { path, value: baseName(path), error: "" };
  }
  async function commitRename() {
    const r0 = renaming;
    if (!r0) return;
    const norm = normalizeEntryName(r0.value, { single: true });
    if (!norm.ok) { r0.error = norm.error; return; }
    const to = joinPath(parentOf(r0.path), norm.name);
    if (to === r0.path) { renaming = null; return; }
    if (byPath.has(to)) { r0.error = `“${norm.name}” already exists here`; return; }
    const r = await fetch(`${api}/api/playgrounds/${id}/files/rename`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ from: r0.path, to }),
    }).catch(() => null);
    if (!r?.ok) { r0.error = r ? `rename failed: ${((await r.json().catch(() => ({}))).error ?? "failed")}` : "network error"; return; }
    renaming = null;
    const m = [{ from: r0.path, to }];
    onmoved(m);
    expanded = remapSet(expanded, m);
    sel = remapSet(sel, m); anchor = to; focused = to;
    await onrefresh();
    void focusRow(to);
  }
  function inputKey(ev: KeyboardEvent, commit: () => void, cancel: () => void) {
    if (ev.key === "Enter") { ev.preventDefault(); commit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); cancel(); }
  }
  function cancelRename() { const p = renaming?.path; renaming = null; if (p) void focusRow(p); }
  function cancelCreate() { creating = null; }
  /** Focus the field; for a rename select the name without its extension, like VS Code. */
  function focusField(el: HTMLInputElement) {
    el.focus();
    const dot = el.value.lastIndexOf(".");
    if (renaming && dot > 0) el.setSelectionRange(0, dot); else el.select();
  }

  // --- delete ---
  let confirm = $state<{ paths: string[] } | null>(null);
  let confirmBtn: HTMLButtonElement | undefined = $state();
  function topLevel(paths: string[]) {
    return paths.filter((p) => !paths.some((o) => o !== p && p.startsWith(`${o}/`)));
  }
  function askDelete(paths: string[]) {
    menu = null;
    const p = topLevel(paths.filter((x) => byPath.has(x)));
    if (!p.length) return;
    confirm = { paths: p };
    void tick().then(() => confirmBtn?.focus());
  }
  async function doDelete() {
    const c = confirm;
    if (!c) return;
    confirm = null;
    const removed: string[] = [];
    const problems: string[] = [];
    for (const p of c.paths) {
      const r = await fetch(`${api}/api/playgrounds/${id}/files?path=${encodeURIComponent(p)}`, { method: "DELETE" }).catch(() => null);
      if (r?.ok) removed.push(p);
      else problems.push(`could not delete “${baseName(p)}”: ${r ? ((await r.json().catch(() => ({}))).error ?? "failed") : "network error"}`);
    }
    if (removed.length) {
      ondeleted(removed);
      const idx = Math.max(0, visible.indexOf(c.paths[0]) - 1);
      const near = visible.filter((v) => !removed.some((r) => isSameOrDescendant(v, r)));
      sel = new Set(); anchor = null;
      await onrefresh();
      const next = near[Math.min(idx, near.length - 1)];
      if (next) void focusRow(next);
    }
    onnotice(problems.length ? problems.join("; ") : `deleted ${removed.length === 1 ? `“${baseName(removed[0])}”` : `${removed.length} items`}`);
  }
  const confirmNames = $derived(
    confirm ? (confirm.paths.length > 3 ? [...confirm.paths.slice(0, 3).map(baseName), `and ${confirm.paths.length - 3} more`] : confirm.paths.map(baseName)).join(", ") : "",
  );
  const confirmHasDir = $derived(!!confirm?.paths.some((p) => byPath.get(p)?.type === "dir"));

  // --- context menu ---
  let menu = $state<{ x: number; y: number; target: string | null } | null>(null);
  let menuEl: HTMLDivElement | undefined = $state();
  function openMenu(x: number, y: number, target: string | null) {
    menu = { x, y, target };
    void tick().then(() => {
      if (!menuEl || !menu) return;
      const r = menuEl.getBoundingClientRect();
      menu = { ...menu, x: Math.max(4, Math.min(x, window.innerWidth - r.width - 4)), y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)) };
      (menuEl.querySelector("[role=menuitem]:not([disabled])") as HTMLElement | null)?.focus();
    });
  }
  function onContext(ev: MouseEvent) {
    ev.preventDefault();
    const e = rowOf(ev);
    if (e) {
      if (!sel.has(e.path)) { sel = new Set([e.path]); anchor = e.path; }
      focused = e.path;
      openMenu(ev.clientX, ev.clientY, e.path);
    } else openMenu(ev.clientX, ev.clientY, null);
  }
  function closeMenu(refocus = true) {
    menu = null;
    if (refocus && focused) void focusRow(focused);
  }
  function onMenuKey(ev: KeyboardEvent) {
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeMenu(); return; }
    if (ev.key === "Tab") { ev.preventDefault(); closeMenu(); return; }
    const items = [...(menuEl?.querySelectorAll("[role=menuitem]:not([disabled])") ?? [])] as HTMLElement[];
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "ArrowDown") { ev.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (ev.key === "ArrowUp") { ev.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (ev.key === "Home") { ev.preventDefault(); items[0]?.focus(); }
    else if (ev.key === "End") { ev.preventDefault(); items[items.length - 1]?.focus(); }
  }
  const menuPaths = $derived(menu?.target ? (sel.has(menu.target) ? [...sel] : [menu.target]) : []);
  const menuSingle = $derived(menuPaths.length === 1 ? byPath.get(menuPaths[0]) ?? null : null);
  /** "New file" from the menu lands in the right-clicked folder, or beside the right-clicked file. */
  const menuNewDir = $derived(menu?.target ? targetDirFor(byPath.get(menu.target) ?? null) : "");
  async function copyPath() {
    const text = menuPaths.join("\n");
    closeMenu();
    try { await navigator.clipboard.writeText(text); onnotice(menuPaths.length > 1 ? "paths copied" : `copied ${text}`); }
    catch { onnotice("could not copy to the clipboard"); }
  }

  // --- "Move to…" (the non-drag way: keyboard, touch) ---
  let mover = $state<{ paths: string[] } | null>(null);
  let moverEl: HTMLDivElement | undefined = $state();
  function askMove() {
    const p = topLevel(menuPaths.filter((x) => byPath.has(x)));
    menu = null;
    if (!p.length) return;
    mover = { paths: p };
    void tick().then(() => (moverEl?.querySelector("button:not([disabled])") as HTMLElement | null)?.focus());
  }
  const moveTargets = $derived.by(() => {
    if (!mover) return [];
    const ps = mover.paths;
    const dirs = entries.filter((e) => e.type === "dir" && !e.collapsed).map((e) => e.path).sort((a, b) => a.localeCompare(b));
    return ["", ...dirs].map((d) => {
      const into = ps.some((p) => byPath.get(p)?.type === "dir" && isSameOrDescendant(d, p));
      const same = ps.every((p) => parentOf(p) === d);
      return { dir: d, disabled: into || same, why: into ? "inside the item itself" : same ? "already here" : "" };
    });
  });
  function modalKey(ev: KeyboardEvent, close: () => void, root: HTMLElement | undefined) {
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); close(); return; }
    if (ev.key !== "Tab" || !root) return;
    const f = [...root.querySelectorAll("button:not([disabled])")] as HTMLElement[];
    if (!f.length) return;
    const i = f.indexOf(document.activeElement as HTMLElement);
    if (ev.shiftKey && i <= 0) { ev.preventDefault(); f[f.length - 1].focus(); }
    else if (!ev.shiftKey && i === f.length - 1) { ev.preventDefault(); f[0].focus(); }
  }
  let confirmEl: HTMLDivElement | undefined = $state();
  function closeConfirm() { confirm = null; if (focused) void focusRow(focused); }
  function closeMover() { mover = null; if (focused) void focusRow(focused); }
</script>

<svelte:window onkeydown={(e) => { if (e.key === "Escape" && dragging) cancelDrag(); }} onpointerdown={(e) => { if (menu && !(e.target as HTMLElement).closest?.(".ft-menu")) menu = null; }} />

<div class="ft" role="presentation" oncontextmenu={onContext} ondragover={onDragOver} ondragleave={onDragLeave} ondrop={onDrop} ondragend={cancelDrag}>
  <button class="root" class:selroot={selDir === ""} class:drop={dropDir === ""} onclick={() => { selDir = ""; sel = new Set(); }} title="workspace root: new files and uploads land here when no folder is selected">{`~/workspace`}</button>
  <div class="tree" role="tree" aria-label="Files" aria-multiselectable="true" tabindex="-1" bind:this={treeEl} onkeydown={onTreeKey} class:rootdrop={dropDir === ""}>
    {#each rows as { e, depth } (e.path)}
      {#if renaming && renaming.path === e.path}
        <div class="rowedit" style:padding-left="{10 + depth * 14}px">
          <input class="xin" aria-label="rename" aria-invalid={!!renaming.error} bind:value={renaming.value} use:focusField
            onkeydown={(ev) => inputKey(ev, commitRename, cancelRename)} onblur={() => (renaming = null)} />
          {#if renaming.error}<div class="err" role="alert">{renaming.error}</div>{/if}
        </div>
      {:else}
        <div class="tr" class:sel={sel.has(e.path) || (e.type === "file" && openPath === e.path && sel.size === 0)} class:drop={dropDir === e.path && e.type === "dir"}
          class:dragsrc={dragging?.includes(e.path)} role="treeitem" aria-level={depth + 1} aria-expanded={e.type === "dir" && !e.collapsed ? isOpen(e) : undefined}
          aria-selected={sel.has(e.path) || openPath === e.path} tabindex={tabbable === e.path ? 0 : -1} title={e.path} data-path={e.path} data-type={e.type}
          draggable="true" style:padding-left="{10 + depth * 14}px"
          onclick={(ev) => onRowClick(ev, e)} onfocus={() => (focused = e.path)} ondragstart={(ev) => onDragStart(ev, e)}>
          <span class="chev" aria-hidden="true">{e.type === "dir" ? (isOpen(e) ? "▾" : "▸") : ""}</span>
          <span class="fic" style:color={iconFor(baseName(e.path), e.type, e.type === "dir" && isOpen(e)).color} aria-hidden="true">{@html iconFor(baseName(e.path), e.type, e.type === "dir" && isOpen(e)).svg}</span>
          <span class="fname" class:dim={e.collapsed}>{baseName(e.path)}</span>
          {#if changes[e.path]}<span class="cdot" title="changed outside the editor" role="img" aria-label="changed outside the editor"></span>{/if}
          <button class="more" tabindex="-1" aria-label="actions for {e.path}" aria-haspopup="menu" onclick={(ev) => { ev.stopPropagation(); if (!sel.has(e.path)) { sel = new Set([e.path]); anchor = e.path; } focused = e.path; const r = (ev.currentTarget as HTMLElement).getBoundingClientRect(); openMenu(r.right - 4, r.bottom, e.path); }}>⋯</button>
        </div>
      {/if}
      {#if creating && creating.dir === e.path && e.type === "dir" && isOpen(e)}
        {@render createRow(depth + 1)}
      {/if}
    {:else}
      {#if !creating}<div class="empty">Empty so far. Create a file, or drop a folder here.</div>{/if}
    {/each}
    {#if creating && creating.dir === ""}{@render createRow(0)}{/if}
    {#if truncated}<div class="empty">Large project: showing the first files only.</div>{/if}
  </div>
  <div class="note" role="status" aria-live="polite">{note}</div>
</div>

{#snippet createRow(depth: number)}
  {#if creating}
    <div class="rowedit" style:padding-left="{10 + depth * 14}px">
      <input class="xin" aria-label={creating.kind === "folder" ? "new folder name" : "new file name"} aria-invalid={!!creating.error}
        placeholder={creating.kind === "folder" ? "folder name (a/b makes both)" : "name.ext (a/b.txt makes the folder)"}
        bind:value={creating.value} use:focusField onkeydown={(ev) => inputKey(ev, commitCreate, cancelCreate)} onblur={cancelCreate} />
      {#if creating.error}<div class="err" role="alert">{creating.error}</div>{/if}
    </div>
  {/if}
{/snippet}

<div class="ghost" bind:this={ghostEl} aria-hidden="true"></div>

{#if menu}
  <div class="ft-menu" role="menu" aria-label="file actions" bind:this={menuEl} style:left="{menu.x}px" style:top="{menu.y}px" tabindex="-1" onkeydown={onMenuKey}>
    <button role="menuitem" onclick={() => startCreate("file", menuNewDir)}>New file</button>
    <button role="menuitem" onclick={() => startCreate("folder", menuNewDir)}>New folder</button>
    {#if menu.target}
      <hr />
      <button role="menuitem" disabled={menuPaths.length !== 1} onclick={() => startRename(menuPaths[0])}>Rename <kbd>F2</kbd></button>
      <button role="menuitem" onclick={askMove}>Move to…</button>
      <button role="menuitem" onclick={() => askDelete(menuPaths)}>Delete{menuPaths.length > 1 ? ` ${menuPaths.length} items` : ""} <kbd>Del</kbd></button>
      <hr />
      <button role="menuitem" onclick={copyPath}>Copy path</button>
      {#if menuSingle}
        <a role="menuitem" href={downloadUrl(api, id, menuSingle.path)} download onclick={() => closeMenu(false)}>{menuSingle.type === "dir" ? "Download as .zip" : "Download"}</a>
      {:else}
        <button role="menuitem" disabled>Download</button>
      {/if}
    {/if}
  </div>
{/if}

{#if confirm}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="veil" role="presentation" onclick={closeConfirm}></div>
  <div class="dlg" role="alertdialog" aria-modal="true" aria-label="confirm delete" bind:this={confirmEl} onkeydown={(ev) => modalKey(ev, closeConfirm, confirmEl)} tabindex="-1">
    <b>Delete {confirmNames}?</b>
    <p>{confirmHasDir ? "The folder and everything inside it will be deleted." : "This cannot be undone."}{hasUnsaved(confirm.paths) ? " You have unsaved edits in an open file here; they will be lost." : ""}</p>
    <div class="acts"><button class="danger" bind:this={confirmBtn} onclick={doDelete}>Delete</button><button onclick={closeConfirm}>Cancel</button></div>
  </div>
{/if}

{#if mover}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div class="veil" role="presentation" onclick={closeMover}></div>
  <div class="dlg" role="dialog" aria-modal="true" aria-label="move to folder" bind:this={moverEl} onkeydown={(ev) => modalKey(ev, closeMover, moverEl)} tabindex="-1">
    <b>Move {mover.paths.length === 1 ? `“${baseName(mover.paths[0])}”` : `${mover.paths.length} items`} to…</b>
    <div class="targets">
      {#each moveTargets as t (t.dir)}
        <button disabled={t.disabled} title={t.why} style:padding-left="{10 + (t.dir ? t.dir.split("/").length - 1 : 0) * 14}px"
          onclick={() => { const p = mover!.paths; mover = null; void doMove(p, t.dir); }}>{t.dir ? baseName(t.dir) : "~/workspace (root)"}{t.dir && t.dir.includes("/") ? ` · ${parentOf(t.dir)}` : ""}</button>
      {/each}
    </div>
    <div class="acts"><button onclick={closeMover}>Cancel</button></div>
  </div>
{/if}

<style>
  .ft{display:flex;flex-direction:column;flex:1;min-height:0}
  .root{all:unset;box-sizing:border-box;font:600 11px var(--mono);color:var(--faint);padding:6px 12px;cursor:pointer;min-height:24px;display:block}
  .root.selroot{color:var(--accent)}
  .root:focus-visible,.tr:focus-visible{outline:2px solid var(--ring,var(--accent));outline-offset:-2px}
  .root.drop,.tree.rootdrop{background:var(--accent-soft);outline:1.5px dashed var(--accent);outline-offset:-2px}
  .tree{flex:1;overflow:auto;padding:4px 0;min-height:60px}
  .tr{display:flex;align-items:center;gap:6px;height:27px;padding-right:6px;font:13px var(--sans);color:var(--text);cursor:pointer;white-space:nowrap;user-select:none;position:relative}
  .tr:hover{background:var(--accent-soft)}
  .tr.sel{background:var(--accent-soft);color:var(--accent);font-weight:500}
  .tr.drop{background:var(--accent-soft);outline:1.5px solid var(--accent);outline-offset:-2px}
  .tr.dragsrc{opacity:.5}
  .chev{width:12px;color:var(--muted);font-size:12px;flex:none;text-align:center}
  .fic{width:16px;height:16px;display:inline-flex;flex:none}
  .fic :global(svg){display:block}
  .fname{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis}.fname.dim{color:var(--faint)}
  .cdot{width:7px;height:7px;border-radius:50%;background:var(--accent);flex:none}
  .more{display:none;background:none;border:0;color:var(--muted);font-size:16px;line-height:1;cursor:pointer;padding:0 6px;border-radius:6px;height:22px}
  .tr:hover .more,.tr:focus-within .more,.tr.sel .more{display:inline-block}
  .more:hover{background:var(--accent-soft);color:var(--text)}
  .note{font-size:12px;color:var(--muted);padding:0 12px;line-height:1.4;overflow-wrap:anywhere}.note:empty{display:none}.note{padding-top:4px;padding-bottom:4px}
  .rowedit{padding-right:8px}
  .xin{width:100%;box-sizing:border-box;background:var(--surface2);color:var(--text);border:1px solid var(--accent);border-radius:6px;font:12.5px var(--mono);padding:5px 8px;margin:2px 0;outline:none}
  .xin[aria-invalid=true]{border-color:var(--danger)}
  .err{color:var(--danger);font-size:11.5px;line-height:1.4;padding:0 2px 4px}
  .empty{padding:10px 14px;font-size:12.5px;color:var(--muted);line-height:1.5}
  .ghost{position:fixed;top:-200px;left:-200px;padding:4px 10px;border-radius:6px;background:var(--accent);color:var(--accent-ink);font:600 12px var(--sans);pointer-events:none;white-space:nowrap}

  .ft-menu{position:fixed;z-index:70;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow);padding:4px;min-width:190px;display:flex;flex-direction:column;outline:none}
  .ft-menu button,.ft-menu a{display:flex;justify-content:space-between;align-items:center;gap:16px;text-align:left;background:none;border:0;color:var(--text);font:13px var(--sans);padding:7px 10px;border-radius:6px;cursor:pointer;text-decoration:none;min-height:32px;box-sizing:border-box}
  .ft-menu button:hover:not(:disabled),.ft-menu a:hover,.ft-menu button:focus-visible,.ft-menu a:focus-visible{background:var(--accent-soft);outline:none}
  .ft-menu button:disabled{color:var(--faint);cursor:default}
  .ft-menu hr{border:0;border-top:1px solid var(--border);margin:4px 2px}
  .ft-menu kbd{font:11px var(--mono);color:var(--faint)}

  .veil{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:70}
  .dlg{position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:12px;padding:18px 20px;z-index:71;width:min(380px,92vw);max-height:80vh;display:flex;flex-direction:column;gap:8px;box-shadow:var(--shadow);outline:none}
  .dlg p{font-size:13px;color:var(--muted);margin:0;line-height:1.5}
  .dlg b{overflow-wrap:anywhere}
  .acts{display:flex;gap:8px;justify-content:flex-end;margin-top:6px}
  .acts button{border:1px solid var(--border);background:var(--surface2);color:var(--text);border-radius:8px;padding:8px 14px;font:600 13px var(--sans);cursor:pointer;min-height:36px}
  .acts button.danger{background:var(--danger);border-color:var(--danger);color:#fff}
  .targets{overflow:auto;display:flex;flex-direction:column;gap:2px;max-height:50vh;border:1px solid var(--border);border-radius:8px;padding:4px}
  .targets button{text-align:left;background:none;border:0;color:var(--text);font:13px var(--sans);padding:8px 10px;border-radius:6px;cursor:pointer;min-height:36px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .targets button:hover:not(:disabled),.targets button:focus-visible{background:var(--accent-soft);outline:none}
  .targets button:disabled{color:var(--faint);cursor:not-allowed}

  /* Touch: bigger targets, the actions button always visible, no iOS zoom on focus. */
  @media (pointer:coarse){
    .tr{height:40px}
    .more{display:inline-block;height:34px;min-width:36px;font-size:20px}
    .xin{font-size:16px;padding:8px 10px}
    .root{min-height:36px;display:flex;align-items:center}
    .ft-menu button,.ft-menu a{min-height:44px}
  }
  @media (max-width:560px){ .tr{height:36px} }
</style>
