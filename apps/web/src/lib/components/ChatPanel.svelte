<script lang="ts">
  import { tick } from "svelte";
  import type { ChatController } from "$lib/agent/chat.svelte";
  import { renderMarkdown } from "$lib/agent/markdown";
  import { buildCards, lastAssistantIds, turnsOf, type Card } from "$lib/agent/edits";
  import EditCards from "./EditCards.svelte";
  import { copyButtons } from "$lib/agent/copy";
  import Collapsible from "./Collapsible.svelte";
  import PermissionCard from "./PermissionCard.svelte";

  let { ctl }: { ctl: ChatController } = $props();
  let draft = $state("");
  let editingId = $state<string | null>(null);
  let editDraft = $state("");
  let editSubmitting = $state<"rewind" | "fork" | null>(null);
  let editTa: HTMLTextAreaElement | undefined = $state();
  let list: HTMLDivElement | undefined = $state();
  let stick = true; // follow the stream unless the student scrolled up

  const ready = $derived(ctl.phase === "ready" && ctl.agent === "up");
  const busy = $derived(ctl.chat.running);
  // Edit cards: drawn under the last assistant message of each finished turn.
  const cardsAt = $derived.by(() => {
    const out = new Map<string, Card[]>();
    const host = ctl.host;
    if (!host) return out;
    const changed = new Map(Object.entries(ctl.turnChanged).map(([k, v]) => [Number(k), v]));
    const turns = turnsOf(ctl.chat.messages);
    const byTurn = buildCards(turns, changed, host, { rootKnown: !!ctl.root });
    const last = lastAssistantIds(ctl.chat.messages);
    for (const [turn, cards] of byTurn) {
      if (busy && turn === turns.length - 1) continue; // still working: files may still change
      const id = last.get(turn);
      if (id) out.set(id, cards);
    }
    return out;
  });
  const empty = $derived(ctl.chat.messages.length === 0);

  function onScroll() {
    if (!list) return;
    stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  }
  $effect(() => {
    // re-run on any transcript change (text deltas included) and keep the latest in view
    ctl.chat.messages.length; ctl.chat.running; ctl.chat.retry; ctl.chat.permissions.length;
    for (const m of ctl.chat.messages) if (m.kind === "assistant") for (const p of m.parts) if (p.type === "text") p.text.length;
    if (stick) tick().then(() => { if (list) list.scrollTop = list.scrollHeight; });
  });

  async function submit() {
    const t = draft;
    if (!t.trim() || busy || !ready) return;
    draft = "";
    stick = true;
    await ctl.send(t);
  }
  const examples = ["Make the heading teal", "Add a contact form", "Explain this file"];
  let ta: HTMLTextAreaElement | undefined = $state();
  function pick(t: string) { draft = t; ta?.focus(); } // fills the input only; the student still presses Send
  function onKey(e: KeyboardEvent) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); }
  }

  $effect(() => {
    ctl.sessionId;
    if (!editSubmitting) { editingId = null; editDraft = ""; }
  });

  function startEdit(id: string, text: string) {
    if (!ready || busy || editSubmitting) return;
    editingId = id;
    editDraft = text;
    void tick().then(() => { editTa?.focus(); editTa?.select(); });
  }

  function cancelEdit() {
    if (editSubmitting) return;
    editingId = null;
    editDraft = "";
  }

  async function submitEdit(mode: "rewind" | "fork") {
    const id = editingId;
    if (!id || !editDraft.trim() || !ready || editSubmitting) return;
    editSubmitting = mode;
    stick = true;
    try {
      const ok = mode === "rewind"
        ? await ctl.rewindAndResend(id, editDraft)
        : await ctl.forkAndResend(id, editDraft);
      if (ok) { editingId = null; editDraft = ""; }
    } finally {
      editSubmitting = null;
    }
  }

  function onEditKey(e: KeyboardEvent) {
    if (e.key === "Escape") { e.preventDefault(); cancelEdit(); }
  }
</script>

<div class="chat">
  <div class="top">
    <span class="ttl">Agent chat</span>
    <span class="sp"></span>
    <button class="ghost" onclick={() => ctl.newConversation()} disabled={!ready || (empty && !busy)} title="Start a fresh conversation">New conversation</button>
  </div>

  {#if ctl.fatal}
    <div class="banner err" role="alert"><b>{ctl.fatal.title}</b><span>{ctl.fatal.hint}</span></div>
  {/if}
  {#if ctl.noKey && ready}
    <div class="banner warn" role="status"><b>No class key is set up for this workspace.</b><span>The agent may use a limited free model. Join with your class code from the start page, or ask your facilitator.</span></div>
  {/if}

  <div class="log" bind:this={list} onscroll={onScroll} role="log" aria-live="polite" aria-label="conversation">
    {#if empty && ready && !ctl.loading}
      <div class="empty"><span class="spark" aria-hidden="true"><img class="mk mk-dark" src="/brand/rtech-icon-secondary.svg" alt="" /><img class="mk mk-light" src="/brand/rtech-icon-primary.svg" alt="" /></span><b>What should we build?</b><span class="mut">Ask for a change in plain words and watch your site update next to this panel.</span>
        <span class="ex">{#each examples as ex (ex)}<button type="button" class="exb" onclick={() => pick(ex)}>{ex}</button>{/each}</span></div>
    {/if}
    {#each ctl.chat.messages as m (m.id)}
      {#if m.kind === "user"}
        {#if editingId === m.id}
          <div class="msg user editing">
            <div class="edit-box">
              <textarea
                class="edit-ta"
                rows="3"
                bind:this={editTa}
                bind:value={editDraft}
                onkeydown={onEditKey}
                disabled={!!editSubmitting}
                aria-label="Edit prompt"
              ></textarea>
              <div class="edit-actions">
                <button type="button" class="edit-cancel" onclick={cancelEdit} disabled={!!editSubmitting}>Cancel</button>
                <button type="button" class="edit-fork" onclick={() => void submitEdit("fork")} disabled={!ready || !editDraft.trim() || !!editSubmitting}>
                  {editSubmitting === "fork" ? "Forking…" : "Fork & resend"}
                </button>
                <button type="button" class="edit-rewind" onclick={() => void submitEdit("rewind")} disabled={!ready || !editDraft.trim() || !!editSubmitting}>
                  {editSubmitting === "rewind" ? "Rewinding…" : "Rewind & resend"}
                </button>
              </div>
            </div>
          </div>
        {:else}
          <div class="msg user">
            {#if ready && !busy && !m.pending}
              <button type="button" class="edit-btn" onclick={() => startEdit(m.id, m.text)} aria-label="Edit prompt" title="Edit prompt">Edit</button>
            {/if}
            <div class="bub">{m.text}</div>
          </div>
        {/if}
      {:else if m.kind === "assistant"}
        <div class="msg assistant">
          {#if m.parts.length}<span class="av" aria-hidden="true"><img class="mk mk-dark" src="/brand/rtech-icon-secondary.svg" alt="" /><img class="mk mk-light" src="/brand/rtech-icon-primary.svg" alt="" /></span>{/if}
          <div class="abody">
          {#each m.parts as p (p.type === "text" ? p.key : p.id)}
            {#if p.type === "text"}
              <div class="md" use:copyButtons={p.text}>{@html renderMarkdown(p.text)}</div>
            {:else}
              <div class="tool" class:run={p.status === "running"} class:fail={p.status === "error"} data-tool={p.name}>
                <span class="ic" aria-hidden="true">{#if p.status === "running"}<i class="spin sm"></i>{:else if p.status === "error"}✕{:else}✓{/if}</span>
                <span class="lbl">{p.label}</span>
              </div>
              {#if p.output}<Collapsible text={p.output} tone={p.status === "error" ? "error" : "plain"} />{/if}
            {/if}
          {/each}
          {#if ctl.host && cardsAt.get(m.id)}<EditCards host={ctl.host} cards={cardsAt.get(m.id)!} locked={busy} />{/if}
          </div>
        </div>
      {:else if m.kind === "notice"}
        <div class="note notice" role="status">{m.text}</div>
      {:else if m.kind === "stopped"}
        <div class="note stopped">Stopped. You can send a new message.</div>
      {:else}
        <div class="note cerror" role="alert" data-kind={m.error.kind}><b>{m.error.title}</b><span>{m.error.hint}</span></div>
      {/if}
    {/each}
    {#if ctl.chat.retry}
      <div class="note retry" role="status" data-kind={ctl.chat.retry.error.kind}><b>{ctl.chat.retry.error.title}</b><span>Retrying automatically (attempt {ctl.chat.retry.attempt}). Press Stop to cancel.</span></div>
    {/if}
    {#each ctl.chat.permissions as perm (perm.id)}
      <PermissionCard {perm} onanswer={(d) => ctl.answerPermission(perm.id, d)} />
    {/each}
  </div>

  {#if ctl.status.kind !== "idle"}
    <div class="status {ctl.status.kind}" class:working={ctl.status.kind === "working"} role="status" data-status={ctl.status.kind}>
      {#if ctl.status.kind === "working"}<span class="dots" aria-hidden="true"><i></i><i></i><i></i></span>
      {:else if ctl.status.kind !== "unavailable"}<span class="spin sm" aria-hidden="true"></span>{/if}
      <span>{ctl.status.text}{ctl.status.kind === "working" ? "…" : ""}</span>
      {#if ctl.status.restart}<button type="button" class="restart" onclick={() => ctl.restart()}>Restart</button>{/if}
    </div>
  {/if}

  <form class="composer" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
    <textarea rows="2" bind:this={ta} bind:value={draft} onkeydown={onKey} disabled={!ready} aria-label="Message the agent"
      placeholder={ready ? "Ask the agent to build something…" : ctl.agent === "up" && ctl.phase !== "failed" ? "Starting the agent…" : "The agent is not running"}></textarea>
    {#if busy}
      <button type="button" class="stop" onclick={() => ctl.stop()} aria-label="Stop">■ Stop</button>
    {:else}
      <button type="submit" class="send" disabled={!ready || !draft.trim()} aria-label="Send">Send</button>
    {/if}
  </form>
  <div class="keys">Enter to send · Shift+Enter for a new line</div>
</div>

<style>
  .chat{display:flex;flex-direction:column;min-height:0;height:100%;font-size:13.5px;line-height:1.5;color:var(--text)}
  .top{display:flex;align-items:center;gap:8px;padding:8px 12px;border-bottom:1px solid var(--border);flex:none}
  .ttl{font:600 12px var(--display);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
  .sp{flex:1}
  .ghost{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:none;color:var(--text);font:500 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s}
  .ghost:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .ghost:active:not(:disabled){background:var(--accent-soft);transform:translateY(1px)}
  .ghost:disabled{opacity:.5;cursor:not-allowed}
  .banner{display:flex;flex-wrap:wrap;gap:2px 8px;align-items:center;margin:10px 12px 0;padding:9px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface2);font-size:12.5px}
  .banner span{color:var(--muted)}
  .banner.err{background:var(--danger-soft);border-color:var(--danger)}
  .banner.err b{color:var(--danger)}
  .banner.warn{border-color:var(--warn)}
  .banner.warn b{color:var(--text)}
  .log{flex:1;min-height:0;overflow-y:auto;padding:14px 12px;display:flex;flex-direction:column;gap:12px}
  .empty{margin:auto;max-width:320px;display:flex;flex-direction:column;gap:8px;align-items:center;text-align:center}
  .empty b{font:600 17px var(--display)}
  .empty .spark{height:34px;display:block}
  .mut{color:var(--muted)}
  .ex{display:flex;flex-direction:column;gap:6px;margin-top:6px;width:100%}
  .exb{padding:7px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface2);color:var(--text);font:500 12.5px var(--sans);cursor:pointer;text-align:left;transition:border-color .12s,background .12s}
  .exb::before{content:"“";color:var(--muted)}.exb::after{content:"”";color:var(--muted)}
  .exb:hover{border-color:var(--accent);background:var(--accent-soft)}
  .exb:active{transform:translateY(1px)}
  .msg.user{display:flex;justify-content:flex-end;align-items:flex-end;gap:6px}
  .bub{max-width:88%;padding:8px 12px;border-radius:12px 12px 3px 12px;background:var(--accent-soft);border:1px solid var(--border);white-space:pre-wrap;overflow-wrap:anywhere}
  .edit-btn{height:24px;padding:0 8px;border-radius:7px;border:1px solid var(--border);background:var(--surface2);color:var(--muted);font:500 11.5px var(--sans);cursor:pointer;opacity:0;transition:opacity .12s,border-color .12s,color .12s;flex:none}
  .msg.user:hover .edit-btn,.msg.user:focus-within .edit-btn,.edit-btn:focus-visible{opacity:1}
  .edit-btn:hover{border-color:var(--accent);color:var(--text)}
  .edit-btn:active{transform:translateY(1px)}
  @media (hover:none){.edit-btn{opacity:1}}
  .msg.user.editing{width:100%}
  .edit-box{width:min(100%,92%);display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:12px;background:var(--surface2);border:1px solid var(--accent)}
  .edit-ta{width:100%;box-sizing:border-box;min-height:64px;max-height:200px;resize:vertical;padding:8px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:13.5px/1.45 var(--sans)}
  .edit-ta:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-color:var(--ring)}
  .edit-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
  .edit-cancel,.edit-fork,.edit-rewind{height:28px;padding:0 11px;border-radius:8px;font:500 12px var(--sans);cursor:pointer;border:1px solid var(--border)}
  .edit-cancel{background:none;color:var(--muted)}
  .edit-cancel:hover:not(:disabled){border-color:var(--text);color:var(--text)}
  .edit-fork{background:var(--surface2);color:var(--text)}
  .edit-fork:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .edit-rewind{border-color:transparent;background:var(--accent);color:var(--accent-ink);font-weight:600}
  .edit-rewind:hover:not(:disabled){filter:brightness(1.08)}
  .edit-cancel:disabled,.edit-fork:disabled,.edit-rewind:disabled{opacity:.5;cursor:not-allowed}
  .msg.assistant{display:grid;grid-template-columns:24px minmax(0,1fr);gap:0 8px;min-width:0}
  .av{display:flex;align-items:center;justify-content:center;width:24px;height:24px;border-radius:7px;background:var(--surface2);border:1px solid var(--border);padding:4px;box-sizing:border-box;margin-top:1px}
  .av :global(.mk){height:100%;width:auto}
  .abody{display:flex;flex-direction:column;gap:6px;min-width:0}
  .md{overflow-wrap:anywhere}
  .md :global(p){margin:0 0 .6em}.md :global(p:last-child){margin-bottom:0}
  .md :global(h3),.md :global(h4),.md :global(h5),.md :global(h6){margin:.8em 0 .3em;font-size:14px;font-family:var(--display)}
  .md :global(ul),.md :global(ol){margin:.3em 0 .6em;padding-left:1.4em}
  .md :global(blockquote){margin:.4em 0;padding:2px 10px;border-left:3px solid var(--border);color:var(--muted)}
  .md :global(hr){border:0;border-top:1px solid var(--border);margin:.8em 0}
  .md :global(a){color:var(--link);text-decoration:underline;text-underline-offset:2px}
  .md :global(code){font:12.5px var(--mono);background:var(--surface2);border:1px solid var(--border);border-radius:5px;padding:0 4px}
  .md :global(pre){position:relative;margin:.5em 0;padding:10px 12px;overflow-x:auto;background:var(--term-bg);color:var(--on-term);border:1px solid var(--term-line);border-radius:10px}
  .md :global(pre code){background:none;border:0;padding:0;color:inherit;font-size:12.5px;white-space:pre}
  .md :global(button.copy){float:right;position:sticky;top:0;right:0;margin:-4px -6px 0 8px;height:22px;padding:0 8px;border-radius:6px;border:1px solid var(--term-line);background:var(--term-btn);color:var(--on-term);font:500 11px var(--sans);cursor:pointer;opacity:.8}
  .md :global(button.copy:hover){opacity:1;border-color:var(--brand-yellow)}
  .md :global(button.copy:active){transform:translateY(1px)}
  .tool{display:flex;align-items:center;gap:8px;padding:4px 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface2);font:12px var(--mono);color:var(--muted);min-width:0}
  .tool .lbl{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .tool .ic{width:14px;text-align:center;color:var(--ok-text);flex:none}
  .tool.fail .ic{color:var(--danger)}
  .tool.run{color:var(--text)}
  .note{display:flex;flex-direction:column;gap:2px;padding:9px 12px;border-radius:10px;font-size:12.5px;border:1px solid var(--border)}
  .note span{color:var(--muted)}
  .note.stopped{color:var(--muted);background:var(--surface2);align-self:flex-start}
  .note.notice{background:var(--surface2);color:var(--muted)}
  .note.cerror{background:var(--danger-soft);border-color:var(--danger)}.note.cerror b{color:var(--danger)}
  .note.retry{background:var(--surface2);border-color:var(--warn)}.note.retry b{color:var(--text)}
  .status{display:flex;align-items:center;gap:8px;padding:6px 12px;color:var(--muted);font-size:12.5px;flex:none}
  .status.restarting,.status.reconnecting,.status.waiting{color:var(--text)}
  .status.unavailable{color:var(--danger)}
  .restart{height:24px;padding:0 12px;border-radius:8px;border:0;background:var(--accent);color:var(--accent-ink);font:600 12px var(--sans);cursor:pointer}
  .restart:hover{filter:brightness(1.08)}.restart:active{transform:translateY(1px)}
  .dots{display:inline-flex;gap:3px}
  .dots i{width:5px;height:5px;border-radius:50%;background:var(--accent);animation:b 1.1s infinite ease-in-out}
  .dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}
  @keyframes b{0%,80%,100%{opacity:.25;transform:scale(.8)}40%{opacity:1;transform:scale(1)}}
  .spin{width:12px;height:12px;border-radius:50%;border:2px solid var(--border);border-top-color:var(--accent);animation:r .8s linear infinite;display:inline-block}
  .spin.sm{width:10px;height:10px;border-width:2px}
  @keyframes r{to{transform:rotate(360deg)}}
  .composer{display:flex;gap:8px;padding:12px 12px 4px;border-top:1px solid var(--border);flex:none;align-items:flex-end}
  textarea{flex:1;min-width:0;resize:none;max-height:140px;padding:8px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface2);color:var(--text);font:13.5px/1.45 var(--sans)}
  textarea::placeholder{color:var(--muted);opacity:1}
  textarea:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-color:var(--ring)}
  textarea:disabled{opacity:.6}
  .keys{padding:0 12px 8px;font-size:11px;color:var(--muted);flex:none}
  .send,.stop{height:38px;padding:0 16px;border:0;border-radius:10px;font:600 13.5px var(--sans);cursor:pointer;flex:none}
  .send{background:var(--accent);color:var(--accent-ink)}
  .send:hover:not(:disabled),.stop:hover{filter:brightness(1.08)}
  .send:active:not(:disabled),.stop:active{transform:translateY(1px)}
  .send:disabled{opacity:.45;cursor:not-allowed}
  .stop{background:var(--danger);color:var(--bg)}
  @media (prefers-reduced-motion:reduce){.dots i,.spin{animation:none}}
</style>
