<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import type { ChatController } from "$lib/agent/chat.svelte";
  import {
    extractClipboardFiles,
    formatFileSize,
    isImageMime,
    validateAttachments,
  } from "$lib/agent/attachments";
  import { renderMarkdown } from "$lib/agent/markdown";
  import { buildCards, lastAssistantIds, turnsOf, type Card } from "$lib/agent/edits";
  import { contextMeter } from "$lib/agent/usage";
  import EditCards from "./EditCards.svelte";
  import { copyButtons } from "$lib/agent/copy";
  import Collapsible from "./Collapsible.svelte";
  import PermissionCard from "./PermissionCard.svelte";
  import QuestionCard from "./QuestionCard.svelte";
  import FormCard from "./FormCard.svelte";
  import { formatRelativeTime, sessionDisplayTitle } from "$lib/agent/sessions";
  import {
    DEFAULT_COMMANDS,
    applyCommandSelection,
    applyMentionSelection,
    detectComposerTrigger,
    filterCommands,
    filterMentions,
    type MentionItem,
    type PaletteCommand,
    type WorkspaceEntry,
  } from "$lib/agent/composer";

  let { ctl, dirs = [], entries = [] }: { ctl: ChatController; dirs?: string[]; entries?: WorkspaceEntry[] } = $props();
  let draft = $state("");
  let cursor = $state(0);
  let dismissed = $state<{ start: number; kind: "mention" | "slash" } | null>(null);
  let activeIndex = $state(0);
  let popoverEl: HTMLDivElement | undefined = $state();
  let editingId = $state<string | null>(null);
  let editDraft = $state("");
  let editSubmitting = $state<"rewind" | "fork" | null>(null);
  let editTa: HTMLTextAreaElement | undefined = $state();
  let list: HTMLDivElement | undefined = $state();
  let stick = true; // follow the stream unless the student scrolled up

  let drawerOpen = $state(false);
  let now = $state(Date.now());
  let renamingId = $state<string | null>(null);
  let renameDraft = $state("");
  let renameBusy = $state(false);
  let deletingId = $state<string | null>(null);
  let deleteBusy = $state(false);
  let renameInput = $state<HTMLInputElement | undefined>(undefined);

  const ready = $derived(ctl.phase === "ready" && ctl.agent === "up");
  const busy = $derived(ctl.chat.running);
  const activeTitle = $derived((ctl.chat.title || ctl.sessions.find((s) => s.id === ctl.sessionId)?.title || "").trim());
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
  const meter = $derived(contextMeter(ctl.chat.usage, ctl.contextLimit));
  const vcsTitle = $derived(
    ctl.vcs
      ? ctl.vcs.worktree
        ? `Branch: ${ctl.vcs.branch} · Worktree: ${ctl.vcs.worktree}`
        : `Git branch: ${ctl.vcs.branch}`
      : "",
  );
  const dirOptions = $derived.by(() => {
    const set = new Set<string>([""]);
    for (const d of dirs) if (d) set.add(d);
    if (ctl.cwd) set.add(ctl.cwd);
    const rest = [...set].filter(Boolean).sort((a, b) => a.localeCompare(b));
    return ["", ...rest];
  });
  const cwdTitle = $derived(ctl.cwd ? `Context directory: ${ctl.cwd}` : "Context directory: workspace root (/)");

  function onScroll() {
    if (!list) return;
    stick = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  }
  $effect(() => {
    // re-run on any transcript change (text deltas included) and keep the latest in view
    ctl.chat.messages.length; ctl.chat.running; ctl.chat.retry; ctl.chat.permissions.length; ctl.chat.questions.length; ctl.chat.forms.length;
    for (const m of ctl.chat.messages) if (m.kind === "assistant") for (const p of m.parts) if (p.type === "text") p.text.length;
    if (stick) tick().then(() => { if (list) list.scrollTop = list.scrollHeight; });
  });

  interface PendingAttachment {
    id: string;
    file: File;
    name: string;
    mime: string;
    size: number;
    previewUrl?: string;
  }
  let pendingFiles = $state<PendingAttachment[]>([]);
  let attachError = $state<string | null>(null);
  let draggingFiles = $state(false);
  let fileInput: HTMLInputElement | undefined = $state();
  let attSeq = 0;

  function addFiles(list: File[]) {
    if (!list.length) return;
    const { accepted, error } = validateAttachments(pendingFiles.length, list);
    attachError = error;
    if (!accepted.length) return;
    const added: PendingAttachment[] = accepted.map((file) => {
      const mime = file.type || "application/octet-stream";
      return {
        id: `att-${++attSeq}`,
        file,
        name: file.name || (isImageMime(mime) ? "pasted-image.png" : "attachment"),
        mime,
        size: file.size,
        previewUrl: isImageMime(mime) ? URL.createObjectURL(file) : undefined,
      };
    });
    pendingFiles = [...pendingFiles, ...added];
  }

  function removePending(id: string) {
    const target = pendingFiles.find((p) => p.id === id);
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    pendingFiles = pendingFiles.filter((p) => p.id !== id);
    if (pendingFiles.length === 0) attachError = null;
  }

  function clearPending() {
    for (const p of pendingFiles) {
      if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    }
    pendingFiles = [];
    attachError = null;
  }

  function onFilePicked(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = input.files ? Array.from(input.files) : [];
    input.value = "";
    addFiles(files);
  }

  function onPaste(e: ClipboardEvent) {
    if (!ready || busy) return;
    const files = extractClipboardFiles(e.clipboardData);
    if (!files.length) return;
    addFiles(files);
    if (!e.clipboardData?.getData("text/plain")) e.preventDefault();
  }

  function onComposerDrop(e: DragEvent) {
    draggingFiles = false;
    if (!ready || busy) return;
    const files = extractClipboardFiles(e.dataTransfer);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  }

  onDestroy(() => {
    for (const p of pendingFiles) {
      if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    }
  });

  async function submit() {
    const t = draft;
    const files = pendingFiles.map((p) => p.file);
    if ((!t.trim() && files.length === 0) || busy || !ready) return;
    draft = "";
    cursor = 0;
    dismissed = null;
    stick = true;
    clearPending();
    await ctl.send(t, files.length ? files : undefined);
  }
  const examples = ["Make the heading teal", "Add a contact form", "Explain this file"];
  let ta: HTMLTextAreaElement | undefined = $state();
  function pick(t: string) { draft = t; cursor = t.length; ta?.focus(); } // fills the input only; the student still presses Send

  const effectiveEntries = $derived<WorkspaceEntry[]>(
    entries.length > 0 ? entries : dirs.map((path) => ({ path, type: "dir" as const })),
  );
  const effectiveCommands = $derived<PaletteCommand[]>(
    ctl.commands.length > 0 ? ctl.commands : DEFAULT_COMMANDS,
  );
  const rawTrigger = $derived(ready ? detectComposerTrigger(draft, cursor) : null);
  const trigger = $derived(
    rawTrigger && dismissed && dismissed.start === rawTrigger.start && dismissed.kind === rawTrigger.kind
      ? null
      : rawTrigger,
  );
  const mentionItems = $derived(
    trigger?.kind === "mention" ? filterMentions(effectiveEntries, trigger.query, ctl.cwd, 12) : [],
  );
  const commandItems = $derived(
    trigger?.kind === "slash" ? filterCommands(effectiveCommands, trigger.query, 12) : [],
  );
  const paletteCount = $derived(
    trigger?.kind === "mention" ? mentionItems.length : trigger?.kind === "slash" ? commandItems.length : 0,
  );

  $effect(() => {
    if (!rawTrigger) dismissed = null;
    else if (dismissed && (dismissed.start !== rawTrigger.start || dismissed.kind !== rawTrigger.kind)) {
      dismissed = null;
    }
  });

  $effect(() => {
    trigger?.kind;
    trigger?.query;
    activeIndex = 0;
  });

  $effect(() => {
    if (paletteCount === 0) activeIndex = 0;
    else if (activeIndex >= paletteCount) activeIndex = paletteCount - 1;
  });

  $effect(() => {
    if (!trigger || !popoverEl) return;
    const idx = activeIndex;
    void tick().then(() => {
      const opt = popoverEl?.querySelectorAll<HTMLElement>('[data-testid="composer-option"]')[idx];
      opt?.scrollIntoView({ block: "nearest" });
    });
  });

  function syncCursor() {
    if (!ta) return;
    cursor = ta.selectionStart ?? draft.length;
  }

  async function selectMention(item: MentionItem) {
    if (!trigger || trigger.kind !== "mention") return;
    const res = applyMentionSelection(draft, trigger, item.relativePath);
    draft = res.text;
    cursor = res.cursor;
    dismissed = null;
    await tick();
    if (ta) {
      ta.focus();
      ta.setSelectionRange(res.cursor, res.cursor);
    }
  }

  async function selectCommand(cmd: PaletteCommand) {
    if (!trigger || trigger.kind !== "slash") return;
    if (cmd.source === "builtin" && (cmd.name === "new" || cmd.name === "clear") && draft.trim() === `/${trigger.query}`) {
      draft = "";
      cursor = 0;
      dismissed = null;
      await ctl.newConversation();
      await tick();
      ta?.focus();
      return;
    }
    const res = applyCommandSelection(draft, trigger, cmd.name);
    draft = res.text;
    cursor = res.cursor;
    dismissed = null;
    await tick();
    if (ta) {
      ta.focus();
      ta.setSelectionRange(res.cursor, res.cursor);
    }
  }

  function selectActive() {
    if (!trigger) return;
    if (trigger.kind === "mention") {
      const item = mentionItems[activeIndex];
      if (item) void selectMention(item);
    } else {
      const cmd = commandItems[activeIndex];
      if (cmd) void selectCommand(cmd);
    }
  }

  function onKey(e: KeyboardEvent) {
    if (trigger && !e.isComposing) {
      if (e.key === "Escape") {
        e.preventDefault();
        dismissed = { start: trigger.start, kind: trigger.kind };
        return;
      }
      if (paletteCount > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          activeIndex = (activeIndex + 1) % paletteCount;
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          activeIndex = (activeIndex - 1 + paletteCount) % paletteCount;
          return;
        }
        if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
          e.preventDefault();
          selectActive();
          return;
        }
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); void submit(); }
  }

  function toggleDrawer() {
    drawerOpen = !drawerOpen;
    renamingId = null;
    deletingId = null;
    if (drawerOpen) {
      now = Date.now();
      void ctl.loadSessions();
    }
  }
  async function pickSession(id: string) {
    if (renamingId || deletingId) return;
    drawerOpen = false;
    await ctl.selectSession(id);
  }
  function startRename(id: string, currentTitle?: string) {
    deletingId = null;
    renamingId = id;
    renameDraft = currentTitle?.trim() || "";
    void tick().then(() => renameInput?.focus());
  }
  async function commitRename() {
    if (!renamingId || renameBusy) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) return;
    renameBusy = true;
    const ok = await ctl.renameSession(renamingId, trimmed);
    renameBusy = false;
    if (ok) {
      renamingId = null;
      renameDraft = "";
    }
  }
  function cancelRename() {
    renamingId = null;
    renameDraft = "";
  }
  function startDelete(id: string) {
    renamingId = null;
    deletingId = id;
  }
  async function confirmDelete(id: string) {
    if (deleteBusy) return;
    deleteBusy = true;
    const ok = await ctl.deleteSession(id);
    deleteBusy = false;
    if (ok) deletingId = null;
  }
  function cancelDelete() {
    deletingId = null;
  }
  function onDrawerKey(e: KeyboardEvent) {
    if (e.key === "Escape" && !renamingId && !deletingId) {
      e.stopPropagation();
      drawerOpen = false;
    }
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
    {#if activeTitle}
      <span class="cur-title" title={activeTitle}>{activeTitle}</span>
    {/if}
    <span class="cwd" title={cwdTitle}>
      <svg class="cwd-ic" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
        <path fill="currentColor" d="M1.75 2.5A1.75 1.75 0 0 0 0 4.25v7.5C0 12.716.784 13.5 1.75 13.5h12.5A1.75 1.75 0 0 0 16 11.75v-5.5A1.75 1.75 0 0 0 14.25 4.5H7.81a.25.25 0 0 1-.19-.088L6.31 2.885A1.75 1.75 0 0 0 4.98 2.25H1.75Z"/>
      </svg>
      <select
        class="cwd-select"
        data-testid="cwd-select"
        aria-label="Context directory"
        value={ctl.cwd}
        disabled={!ready || busy}
        onchange={(e) => void ctl.setCwd(e.currentTarget.value)}
      >
        {#each dirOptions as d (d)}
          <option value={d}>{d ? d : "/"}</option>
        {/each}
      </select>
    </span>
    {#if ctl.vcs}
      <span class="vcs" data-testid="git-badge" title={vcsTitle}>
        <svg class="vcs-ic" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path fill="currentColor" d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z"/>
        </svg>
        <span class="vcs-branch">{ctl.vcs.branch}</span>
      </span>
    {/if}
    <span class="sp"></span>
    <button
      type="button"
      class="ghost sess-btn"
      aria-expanded={drawerOpen}
      aria-controls="chat-sessions-drawer"
      onclick={toggleDrawer}
      disabled={!ready}
      title="View and switch previous conversations"
    >
      Conversations{#if ctl.sessions.length > 0}<span class="cnt">{ctl.sessions.length}</span>{/if}
      <span class="chev" aria-hidden="true">{drawerOpen ? "▴" : "▾"}</span>
    </button>
    <button class="ghost" onclick={() => { drawerOpen = false; void ctl.newConversation(); }} disabled={!ready || (empty && !busy)} title="Start a fresh conversation">New conversation</button>
  </div>

  {#if drawerOpen}
    <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
    <div id="chat-sessions-drawer" class="drawer" role="region" aria-label="Conversations" onkeydown={onDrawerKey}>
      <div class="drawer-hd">
        <span class="drawer-ttl">Previous conversations</span>
        <div class="drawer-acts">
          <button
            type="button"
            class="mini-btn"
            onclick={() => { drawerOpen = false; void ctl.newConversation(); }}
            disabled={!ready}
          >+ New</button>
          <button type="button" class="icon-btn" aria-label="Close conversations" onclick={() => { drawerOpen = false; }}>✕</button>
        </div>
      </div>

      {#if ctl.sessionsLoading && ctl.sessions.length === 0}
        <div class="drawer-empty"><span class="spin sm" aria-hidden="true"></span> Loading conversations…</div>
      {:else if ctl.sessions.length === 0}
        <div class="drawer-empty">No previous conversations yet. Send a message to start one.</div>
      {:else}
        <ul class="sess-list" role="list">
          {#each ctl.sessions as s (s.id)}
            {@const isCurrent = s.id === ctl.sessionId}
            {@const isRunning = ctl.activeSessions.has(s.id) || (isCurrent && busy)}
            {@const rel = formatRelativeTime(s.time?.updated ?? s.time?.created, now)}
            <li class="sess-item" class:current={isCurrent}>
              {#if renamingId === s.id}
                <form class="rename-form" onsubmit={(e) => { e.preventDefault(); void commitRename(); }}>
                  <input
                    bind:this={renameInput}
                    bind:value={renameDraft}
                    class="rename-in"
                    type="text"
                    aria-label="Conversation title"
                    placeholder="Conversation title"
                    disabled={renameBusy}
                    onkeydown={(e) => { if (e.key === "Escape") { e.preventDefault(); cancelRename(); } }}
                  />
                  <button type="submit" class="mini-btn accent" disabled={renameBusy || !renameDraft.trim()}>Save</button>
                  <button type="button" class="mini-btn" onclick={cancelRename} disabled={renameBusy}>Cancel</button>
                </form>
              {:else if deletingId === s.id}
                <div class="del-confirm">
                  <span class="del-msg">Delete "{sessionDisplayTitle(s)}"?</span>
                  <div class="del-acts">
                    <button type="button" class="mini-btn danger" onclick={() => confirmDelete(s.id)} disabled={deleteBusy}>Delete</button>
                    <button type="button" class="mini-btn" onclick={cancelDelete} disabled={deleteBusy}>Cancel</button>
                  </div>
                </div>
              {:else}
                <button
                  type="button"
                  class="sess-pick"
                  aria-current={isCurrent ? "true" : undefined}
                  onclick={() => pickSession(s.id)}
                >
                  <span class="sess-main">
                    <span class="sess-title">{sessionDisplayTitle(s)}</span>
                    <span class="sess-meta">
                      {#if isRunning}
                        <span class="badge run"><i class="spin sm" aria-hidden="true"></i> Running</span>
                      {:else if isCurrent}
                        <span class="badge active">Active</span>
                      {/if}
                      {#if rel}<span class="sess-time">{rel}</span>{/if}
                    </span>
                  </span>
                </button>
                <div class="sess-ops">
                  <button
                    type="button"
                    class="icon-btn"
                    aria-label="Rename conversation"
                    title="Rename conversation"
                    onclick={() => startRename(s.id, s.title)}
                  >✎</button>
                  <button
                    type="button"
                    class="icon-btn danger"
                    aria-label="Delete conversation"
                    title="Delete conversation"
                    onclick={() => startDelete(s.id)}
                  >🗑</button>
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}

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
            <div class="bub">
              {#if m.attachments?.length}
                <div class="msg-atts" data-testid="user-attachments">
                  {#each m.attachments as a}
                    <span class="att-chip" title={a.name}>
                      <span class="att-ic" aria-hidden="true">{isImageMime(a.mime) ? "🖼" : "📎"}</span>
                      <span class="att-name">{a.name}</span>
                    </span>
                  {/each}
                </div>
              {/if}
              {#if m.text}<div>{m.text}</div>{/if}
            </div>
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
    {#each ctl.chat.questions as q (q.id)}
      <QuestionCard question={q} onanswer={(a) => ctl.answerQuestion(q.id, a)} ondismiss={() => ctl.dismissQuestion(q.id)} />
    {/each}
    {#each ctl.chat.forms as f (f.id)}
      <FormCard form={f} onanswer={(a) => ctl.answerForm(f.id, a)} ondismiss={() => ctl.cancelForm(f.id)} />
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

  <div
    class="composer-wrap"
    class:dragover={draggingFiles}
    ondragover={(e) => {
      if (!ready || busy || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      draggingFiles = true;
    }}
    ondragleave={(e) => { if (e.currentTarget === e.target) draggingFiles = false; }}
    ondrop={onComposerDrop}
  >
    {#if trigger}
      <div
        id="composer-autocomplete"
        class="ac-pop"
        bind:this={popoverEl}
        role="listbox"
        aria-label={trigger.kind === "mention" ? "Workspace files and folders" : "Skills and commands"}
        data-testid="composer-popover"
        data-kind={trigger.kind}
      >
        <div class="ac-hd">
          <span>{trigger.kind === "mention" ? "Files & folders" : "Skills & commands"}</span>
          {#if trigger.kind === "mention" && ctl.cwd}
            <span class="ac-cwd">in {ctl.cwd}/</span>
          {/if}
        </div>
        <div class="ac-list">
          {#if trigger.kind === "mention"}
            {#if mentionItems.length === 0}
              <div class="ac-empty">No matching files or folders</div>
            {:else}
              {#each mentionItems as item, i (item.path)}
                <button
                  type="button"
                  role="option"
                  aria-selected={i === activeIndex}
                  data-testid="composer-option"
                  class="ac-opt"
                  class:active={i === activeIndex}
                  onmousedown={(e) => e.preventDefault()}
                  onclick={() => void selectMention(item)}
                >
                  <span class="ac-ic" aria-hidden="true">{item.type === "dir" ? "📁" : "📄"}</span>
                  <span class="ac-main">
                    <span class="ac-name">@{item.relativePath}</span>
                    {#if !item.insideCwd}
                      <span class="ac-sub">{item.path}</span>
                    {/if}
                  </span>
                  <span class="ac-tag">{item.type}</span>
                </button>
              {/each}
            {/if}
          {:else}
            {#if commandItems.length === 0}
              <div class="ac-empty">No matching skills or commands</div>
            {:else}
              {#each commandItems as cmd, i (cmd.name)}
                <button
                  type="button"
                  role="option"
                  aria-selected={i === activeIndex}
                  data-testid="composer-option"
                  class="ac-opt"
                  class:active={i === activeIndex}
                  onmousedown={(e) => e.preventDefault()}
                  onclick={() => void selectCommand(cmd)}
                >
                  <span class="ac-ic slash" aria-hidden="true">/</span>
                  <span class="ac-main">
                    <span class="ac-name">/{cmd.name}</span>
                    {#if cmd.description}
                      <span class="ac-desc">{cmd.description}</span>
                    {/if}
                  </span>
                  <span class="ac-tag">{cmd.source}</span>
                </button>
              {/each}
            {/if}
          {/if}
        </div>
      </div>
    {/if}
    {#if pendingFiles.length > 0}
      <div class="pending-atts" data-testid="pending-attachments">
        {#each pendingFiles as p (p.id)}
          <div class="pending-chip">
            {#if p.previewUrl}
              <img class="pending-thumb" src={p.previewUrl} alt={p.name} />
            {:else}
              <span class="pending-ic" aria-hidden="true">📎</span>
            {/if}
            <span class="pending-meta">
              <span class="pending-name" title={p.name}>{p.name}</span>
              <span class="pending-size">{formatFileSize(p.size)}</span>
            </span>
            <button type="button" class="pending-rm" onclick={() => removePending(p.id)} aria-label={`Remove ${p.name}`}>×</button>
          </div>
        {/each}
      </div>
    {/if}
    {#if attachError}
      <div class="att-err" role="alert" data-testid="attachment-error">{attachError}</div>
    {/if}
    <input
      type="file"
      hidden
      multiple
      accept="image/*,.pdf,.txt,.md,.json,.csv,.html,.css,.js,.ts,.tsx,.jsx,.py,.xml,.yaml,.yml,.svg"
      bind:this={fileInput}
      onchange={onFilePicked}
      aria-label="Attach image or file"
    />
    <form class="composer" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
      <button
        type="button"
        class="attach-btn"
        onclick={() => fileInput?.click()}
        disabled={!ready || busy}
        aria-label="Attach image or file"
        title="Attach image or file"
        data-testid="chat-attach-btn"
      >
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
          <path fill="currentColor" d="M4.5 3a2.5 2.5 0 0 1 5 0v9a1.5 1.5 0 0 1-3 0V5a.75.75 0 0 1 1.5 0v7a.25.25 0 0 0 .5 0V3a1 1 0 0 0-2 0v9a3 3 0 0 0 6 0V5a.75.75 0 0 1 1.5 0v7a4.5 4.5 0 1 1-9 0V3Z"/>
        </svg>
      </button>
      <textarea
        rows="2"
        bind:this={ta}
        bind:value={draft}
        oninput={syncCursor}
        onclick={syncCursor}
        onkeyup={syncCursor}
        onselect={syncCursor}
        onkeydown={onKey}
        onpaste={onPaste}
        disabled={!ready}
        aria-label="Message the agent"
        aria-autocomplete="list"
        aria-expanded={!!trigger}
        aria-controls={trigger ? "composer-autocomplete" : undefined}
        placeholder={ready ? "Ask the agent to build something… (@ files, / skills, paste or drop images)" : ctl.agent === "up" && ctl.phase !== "failed" ? "Starting the agent…" : "The agent is not running"}
      ></textarea>
      {#if busy}
        <button type="button" class="stop" onclick={() => ctl.stop()} aria-label="Stop">■ Stop</button>
      {:else}
        <button type="submit" class="send" disabled={!ready || (!draft.trim() && pendingFiles.length === 0)} aria-label="Send">Send</button>
      {/if}
    </form>
  </div>
  <div class="foot">
    <div class="keys">Enter to send · Shift+Enter newline · Paste/drop images &amp; files · @ files · / skills</div>
    {#if meter}
      <span class="ctx" class:warn={meter.tone === "warn"} class:danger={meter.tone === "danger"} data-testid="context-meter" title={meter.tooltip} aria-label={meter.ariaLabel}>
        {#if meter.pct !== null}<span class="ctx-bar" aria-hidden="true"><i style:width="{meter.barPct}%"></i></span>{/if}
        <span class="ctx-txt">{meter.label}</span>
      </span>
    {/if}
  </div>
</div>

<style>
  .chat{display:flex;flex-direction:column;min-height:0;height:100%;font-size:13.5px;line-height:1.5;color:var(--text)}
  .top{display:flex;align-items:center;flex-wrap:wrap;gap:6px;padding:8px 12px;border-bottom:1px solid var(--border);flex:none;min-width:0}
  .ttl{font:600 12px var(--display);letter-spacing:.06em;text-transform:uppercase;color:var(--muted);flex:none}
  .cur-title{font-size:12px;color:var(--text);opacity:.85;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;max-width:180px}
  .cwd{display:inline-flex;align-items:center;gap:4px;max-width:190px;padding:2px 6px;border-radius:999px;border:1px solid var(--border);background:var(--surface2);color:var(--text);min-width:0}
  .cwd-ic{flex:none;color:var(--muted)}
  .cwd-select{border:0;background:transparent;color:inherit;font:500 11px var(--mono);min-width:0;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:pointer;padding:0}
  .cwd-select:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-radius:4px}
  .cwd-select:disabled{opacity:.55;cursor:not-allowed}
  .vcs{display:inline-flex;align-items:center;gap:4px;max-width:160px;padding:2px 7px;border-radius:999px;border:1px solid var(--border);background:var(--surface2);font:500 11px var(--mono);color:var(--text);min-width:0}
  .vcs-ic{flex:none;color:var(--muted)}
  .vcs-branch{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .sp{flex:1}
  .ghost{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:none;color:var(--text);font:500 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s;display:inline-flex;align-items:center;gap:5px;white-space:nowrap;flex:none}
  .ghost:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .ghost:active:not(:disabled){background:var(--accent-soft);transform:translateY(1px)}
  .ghost:disabled{opacity:.5;cursor:not-allowed}
  .cnt{padding:0 5px;border-radius:999px;background:var(--surface2);border:1px solid var(--border);font-size:11px;line-height:1.4;color:var(--muted)}
  .chev{font-size:10px;color:var(--muted)}
  .drawer{border-bottom:1px solid var(--border);background:var(--surface2);padding:8px 10px;display:flex;flex-direction:column;gap:8px;max-height:260px;overflow-y:auto;flex:none}
  .drawer-hd{display:flex;align-items:center;justify-content:space-between;gap:8px}
  .drawer-ttl{font:600 11.5px var(--display);letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
  .drawer-acts{display:flex;align-items:center;gap:4px}
  .drawer-empty{display:flex;align-items:center;gap:8px;padding:10px 6px;color:var(--muted);font-size:12.5px}
  .sess-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:4px}
  .sess-item{display:flex;align-items:center;gap:4px;border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:2px 4px 2px 2px;transition:border-color .12s,background .12s}
  .sess-item.current{border-color:var(--accent);background:var(--accent-soft)}
  .sess-pick{flex:1;min-width:0;text-align:left;background:none;border:0;color:var(--text);padding:5px 8px;cursor:pointer;font:inherit;border-radius:6px}
  .sess-pick:hover{background:rgba(255,255,255,.04)}
  .sess-main{display:flex;flex-direction:column;gap:2px;min-width:0}
  .sess-title{font-size:12.5px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .sess-meta{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--muted)}
  .badge{display:inline-flex;align-items:center;gap:4px;padding:0 6px;border-radius:999px;font-size:10.5px;font-weight:600;line-height:1.5}
  .badge.active{background:var(--accent);color:var(--accent-ink)}
  .badge.run{background:var(--surface2);border:1px solid var(--accent);color:var(--text)}
  .sess-ops{display:flex;align-items:center;gap:2px;flex:none}
  .icon-btn{width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:6px;background:none;color:var(--muted);cursor:pointer;font-size:12px}
  .icon-btn:hover:not(:disabled){color:var(--text);border-color:var(--border);background:var(--surface2)}
  .icon-btn.danger:hover:not(:disabled){color:var(--danger);border-color:var(--danger);background:var(--danger-soft)}
  .mini-btn{height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:500 11.5px var(--sans);cursor:pointer;white-space:nowrap}
  .mini-btn:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .mini-btn.accent{background:var(--accent);color:var(--accent-ink);border-color:transparent;font-weight:600}
  .mini-btn.danger{background:var(--danger);color:var(--bg);border-color:transparent;font-weight:600}
  .mini-btn:disabled{opacity:.5;cursor:not-allowed}
  .rename-form{display:flex;align-items:center;gap:4px;width:100%;padding:4px}
  .rename-in{flex:1;min-width:0;height:26px;padding:0 8px;border-radius:6px;border:1px solid var(--border);background:var(--surface2);color:var(--text);font:12.5px var(--sans)}
  .del-confirm{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:4px 6px}
  .del-msg{font-size:12px;color:var(--danger);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .del-acts{display:flex;align-items:center;gap:4px;flex:none}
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
  .composer-wrap{position:relative;flex:none}
  .composer-wrap.dragover{outline:2px dashed var(--accent);outline-offset:-3px;background:var(--accent-soft)}
  .msg-atts{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}
  .att-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;border:1px solid var(--border);background:var(--surface2);font:500 11.5px var(--mono);color:var(--text);max-width:240px}
  .att-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pending-atts{display:flex;flex-wrap:wrap;gap:6px;padding:8px 12px 0;border-top:1px solid var(--border)}
  .pending-chip{display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border-radius:8px;border:1px solid var(--border);background:var(--surface2);max-width:220px}
  .pending-thumb{width:28px;height:28px;object-fit:cover;border-radius:5px;flex:none}
  .pending-ic{font-size:14px;flex:none}
  .pending-meta{display:flex;flex-direction:column;min-width:0;line-height:1.2}
  .pending-name{font:500 11.5px var(--mono);color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .pending-size{font:400 10.5px var(--mono);color:var(--muted)}
  .pending-rm{border:0;background:none;color:var(--muted);cursor:pointer;font-size:15px;line-height:1;padding:0 2px}
  .pending-rm:hover{color:var(--danger)}
  .att-err{padding:4px 12px 0;font-size:11.5px;color:var(--danger)}
  .attach-btn{height:38px;width:36px;display:inline-grid;place-items:center;border:1px solid var(--border);border-radius:10px;background:var(--surface2);color:var(--muted);cursor:pointer;flex:none}
  .attach-btn:hover:not(:disabled){color:var(--text);border-color:var(--accent)}
  .attach-btn:disabled{opacity:.45;cursor:not-allowed}
  .ac-pop{position:absolute;left:12px;right:12px;bottom:calc(100% + 4px);z-index:20;display:flex;flex-direction:column;max-height:240px;border:1px solid var(--border);border-radius:10px;background:var(--surface);box-shadow:0 8px 24px rgba(0,0,0,.28);overflow:hidden}
  .ac-hd{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-bottom:1px solid var(--border);background:var(--surface2);font:600 11px var(--sans);color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
  .ac-cwd{font:500 11px var(--mono);text-transform:none;letter-spacing:0;color:var(--text)}
  .ac-list{overflow-y:auto;display:flex;flex-direction:column;padding:4px;gap:2px}
  .ac-empty{padding:10px;font-size:12px;color:var(--muted);text-align:center}
  .ac-opt{display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:7px;background:transparent;color:var(--text);text-align:left;cursor:pointer;font:12.5px/1.35 var(--sans)}
  .ac-opt:hover,.ac-opt.active{background:var(--surface2);outline:1px solid var(--border)}
  .ac-opt.active{outline-color:var(--ring)}
  .ac-ic{width:16px;text-align:center;flex:none;font-size:12px}
  .ac-ic.slash{font:700 13px var(--mono);color:var(--accent)}
  .ac-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
  .ac-name{font:500 12.5px var(--mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ac-sub,.ac-desc{font-size:11.5px;color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ac-tag{flex:none;padding:1px 6px;border-radius:999px;border:1px solid var(--border);font:500 10px var(--mono);color:var(--muted);text-transform:uppercase}
  .composer{display:flex;gap:8px;padding:12px 12px 4px;border-top:1px solid var(--border);flex:none;align-items:flex-end}
  textarea{flex:1;min-width:0;resize:none;max-height:140px;padding:8px 12px;border-radius:10px;border:1px solid var(--border);background:var(--surface2);color:var(--text);font:13.5px/1.45 var(--sans)}
  textarea::placeholder{color:var(--muted);opacity:1}
  textarea:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-color:var(--ring)}
  textarea:disabled{opacity:.6}
  .foot{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 12px 8px;flex:none;min-width:0}
  .keys{font-size:11px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .ctx{display:inline-flex;align-items:center;gap:6px;font:500 11px var(--mono);color:var(--muted);flex:none;cursor:help}
  .ctx-bar{width:40px;height:4px;border-radius:999px;background:var(--border);overflow:hidden;flex:none}
  .ctx-bar i{display:block;height:100%;background:var(--accent);border-radius:999px;transition:width .2s ease}
  .ctx.warn{color:var(--warn)}.ctx.warn .ctx-bar i{background:var(--warn)}
  .ctx.danger{color:var(--danger)}.ctx.danger .ctx-bar i{background:var(--danger)}
  .send,.stop{height:38px;padding:0 16px;border:0;border-radius:10px;font:600 13.5px var(--sans);cursor:pointer;flex:none}
  .send{background:var(--accent);color:var(--accent-ink)}
  .send:hover:not(:disabled),.stop:hover{filter:brightness(1.08)}
  .send:active:not(:disabled),.stop:active{transform:translateY(1px)}
  .send:disabled{opacity:.45;cursor:not-allowed}
  .stop{background:var(--danger);color:var(--bg)}
  @media (prefers-reduced-motion:reduce){.dots i,.spin{animation:none}}
</style>
