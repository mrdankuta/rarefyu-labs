<script lang="ts">
  import { onMount } from "svelte";
  import type { EditorView } from "@codemirror/view";
  import { gotoLine } from "@codemirror/search";
  import { applySettings, onEditorStatus, fileInfo, type EditorStatus } from "$lib/editor/state";
  import { INDENT_CHOICES, loadSettings, setSettings, type EditorSettings, type IndentChoice } from "$lib/editor/settings";
  import { formatJson } from "$lib/editor/format";

  interface Props {
    getView: () => EditorView | null;
    dirty: boolean;
    conflict: boolean;
    autosave: boolean;
    fontSize: number;
    onFont: (delta: number) => void;
  }
  let { getView, dirty, conflict, autosave = $bindable(), fontSize, onFont }: Props = $props();

  let settings = $state<EditorSettings>(loadSettings());
  let st = $state<EditorStatus | null>(null);
  let open = $state(false);
  let note = $state("");
  let root: HTMLDivElement;
  let gear: HTMLButtonElement;

  onMount(() => {
    const off = onEditorStatus((s) => (st = s), getView());
    const away = (e: PointerEvent) => { if (open && !root.contains(e.target as Node)) open = false; };
    document.addEventListener("pointerdown", away);
    return () => { off(); document.removeEventListener("pointerdown", away); };
  });

  function change(patch: Partial<EditorSettings>) {
    settings = { ...settings, ...patch };
    setSettings(settings);
    const v = getView();
    if (v) applySettings(v, settings);
  }
  function close() { open = false; gear?.focus(); }
  function onKey(e: KeyboardEvent) { if (e.key === "Escape" && open) { e.stopPropagation(); close(); } }

  function format() {
    const v = getView();
    if (!v) return;
    const info = fileInfo(v.state);
    const r = formatJson(v.state.sliceDoc(), info.indent.tabs ? "\t" : info.indent.size);
    if (!r.ok) { note = r.error; return; }
    if (r.text !== v.state.sliceDoc()) v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: r.text }, userEvent: "input.format" });
    note = "Formatted";
    v.focus();
  }
  const indentLabel = (i: IndentChoice) => (i === "auto" ? "Automatic (by language)" : i === "tab" ? "Tabs" : `${i} spaces`);
  const info = $derived(st?.info ?? null);
  const hasFile = $derived(!!info?.path);
  const saveText = $derived(info?.mode === "readonly" || info?.mode === "binary" ? "Read-only" : conflict ? "Changed on disk" : dirty ? (autosave ? "Saving soon…" : "Unsaved") : "Saved");
</script>

<div class="wrap"><div class="bar" bind:this={root} role="toolbar" aria-label="Editor status and settings" tabindex="-1" onkeydown={onKey}>
  {#if hasFile && st}
    <button class="it" onclick={() => { const v = getView(); if (v) { gotoLine(v); } }} title="Go to line (Ctrl/Cmd+G)" aria-label="Line {st.line}, column {st.col}. Go to line">Ln {st.line}, Col {st.col}</button>
    {#if st.selections > 1 || st.selected > 0}<span class="it">{st.selections > 1 ? `${st.selections} cursors` : ""}{st.selections > 1 && st.selected ? " · " : ""}{st.selected ? `${st.selected} selected` : ""}</span>{/if}
    {#if st.problems > 0}<span class="it warn" title="See the marks in the gutter">⚠ {st.problems} {st.problems === 1 ? "problem" : "problems"}</span>{/if}
    {#if info && info.mode !== "normal"}<span class="it warn" title={info.reason}>{info.mode === "large" ? "Large file" : info.mode === "binary" ? "Binary" : "Read-only"}</span>{/if}
    {#if info?.lang === "json" && info.mode === "normal"}<button class="it" onclick={format} title="Pretty-print this JSON">Format</button>{/if}
    <span class="sp"></span>
    <button class="it opt" onclick={() => (open = true)} title="Indentation (change in settings)">{info?.indent.tabs ? "Tabs" : `Spaces: ${info?.indent.size}`}</button>
    <span class="it opt">{st.langLabel}</span>
    <span class="it opt2" title="Files are saved as UTF-8">UTF-8</span>
    <span class="it opt2" title="Line endings of this file">{info?.eol}</span>
    <button class="it opt2" aria-pressed={settings.wrap} onclick={() => change({ wrap: !settings.wrap })} title="Wrap long lines">Wrap: {settings.wrap ? "on" : "off"}</button>
    <span class="it" role="status" aria-live="polite" class:warn={conflict}>{saveText}{note ? ` · ${note}` : ""}</span>
  {:else}
    <span class="it">No file open</span><span class="sp"></span>
  {/if}
  <button bind:this={gear} class="it gear" aria-haspopup="dialog" aria-expanded={open} aria-controls="ed-settings" aria-label="Editor settings" onclick={() => (open = !open)}>⚙ Settings</button>
  {#if open}
    <div class="pop" id="ed-settings" role="dialog" aria-label="Editor settings">
      <div class="row"><span id="fs-l">Text size</span><span class="fsb" role="group" aria-labelledby="fs-l"><button aria-label="smaller text" onclick={() => onFont(-1)}>A−</button><b>{fontSize}</b><button aria-label="larger text" onclick={() => onFont(1)}>A+</button></span></div>
      <label class="row"><span>Wrap long lines</span><input type="checkbox" checked={settings.wrap} onchange={(e) => change({ wrap: e.currentTarget.checked })} /></label>
      <label class="row"><span>Show spaces and tabs</span><input type="checkbox" checked={settings.whitespace} onchange={(e) => change({ whitespace: e.currentTarget.checked })} /></label>
      <label class="row"><span>Indentation</span>
        <select value={settings.indent} onchange={(e) => change({ indent: e.currentTarget.value as IndentChoice })}>{#each INDENT_CHOICES as c}<option value={c}>{indentLabel(c)}</option>{/each}</select></label>
      <label class="row"><span>Auto-save</span><input type="checkbox" bind:checked={autosave} /></label>
      <p class="hint"><b>Tab</b> indents. To move focus out of the editor with the keyboard press <kbd>Esc</kbd> then <kbd>Tab</kbd> (or <kbd>Ctrl</kbd>+<kbd>M</kbd> to switch it on and off).</p>
      <p class="hint"><kbd>Ctrl/Cmd</kbd>+ <kbd>/</kbd> comment · <kbd>G</kbd> go to line · <kbd>D</kbd> next match · <kbd>F</kbd> find · <kbd>P</kbd> open file · <kbd>Alt</kbd>+<kbd>↑↓</kbd> move line · <kbd>Shift</kbd>+<kbd>Alt</kbd>+<kbd>↓</kbd> duplicate line</p>
    </div>
  {/if}
</div></div>

<style>
  .wrap{container-type:inline-size;flex:none}
  .bar{position:relative;display:flex;align-items:center;flex-wrap:wrap;gap:2px 4px;padding:2px 8px;border-top:1px solid var(--border);font:12px var(--sans);color:var(--muted);flex:none;min-height:26px}
  .sp{flex:1}
  .it{background:none;border:0;color:inherit;font:inherit;padding:2px 6px;border-radius:4px;white-space:nowrap}
  button.it{cursor:pointer}button.it:hover{background:var(--accent-soft);color:var(--text)}
  button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid var(--accent);outline-offset:1px}
  .warn{color:var(--warn)}
  .gear{font-weight:500}
  .pop{position:absolute;right:6px;bottom:30px;z-index:20;width:min(330px,calc(100vw - 24px));background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.28);display:flex;flex-direction:column;gap:8px}
  .row{display:flex;align-items:center;justify-content:space-between;gap:12px;font-size:13px}
  .row select{background:var(--surface2,var(--surface));color:inherit;border:1px solid var(--border);border-radius:5px;padding:2px 4px}
  .fsb{display:inline-flex;align-items:center;gap:8px}
  .fsb button{background:var(--surface2,var(--surface));color:inherit;border:1px solid var(--border);border-radius:5px;padding:1px 8px;cursor:pointer}
  .hint{margin:0;font-size:12px;color:var(--muted);line-height:1.5}
  kbd{font:11px var(--mono);border:1px solid var(--border);border-radius:3px;padding:0 3px}
  @container (max-width:560px){.opt2{display:none}}
  @container (max-width:380px){.opt{display:none}}
</style>
