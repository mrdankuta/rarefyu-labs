<script lang="ts">
  import type { UiQuestion } from "$lib/agent/events";

  let {
    question,
    onanswer,
    ondismiss,
  }: {
    question: UiQuestion;
    onanswer: (answers: string[][]) => void;
    ondismiss: () => void;
  } = $props();

  const busy = $derived(question.status === "sending");
  let custom = $state<string[]>([]);
  let picked = $state<Record<number, string[]>>({});

  function toggleOption(idx: number, label: string, multiple?: boolean) {
    const prev = picked[idx] ?? [];
    if (multiple) {
      picked = {
        ...picked,
        [idx]: prev.includes(label) ? prev.filter((x) => x !== label) : [...prev, label],
      };
    } else {
      picked = { ...picked, [idx]: prev.includes(label) ? [] : [label] };
    }
  }

  function submit() {
    if (busy) return;
    const answers = question.items.map((_, i) => {
      const sel = picked[i] ?? [];
      const txt = (custom[i] ?? "").trim();
      return txt ? [...sel, txt] : sel;
    });
    if (answers.every((a) => a.length === 0)) return;
    onanswer(answers);
  }
</script>

<div class="qcard" role="alert" data-question={question.id}>
  {#each question.items as item, i (i)}
    <div class="qitem">
      {#if item.header}<span class="hdr">{item.header}</span>{/if}
      <b>{item.question}</b>
      {#if item.options?.length}
        <div class="opts">
          {#each item.options as opt (opt.label)}
            {@const active = (picked[i] ?? []).includes(opt.label)}
            <button
              type="button"
              class="opt"
              class:active
              disabled={busy}
              onclick={() => toggleOption(i, opt.label, item.multiple)}
              title={opt.description}
            >
              {opt.label}
            </button>
          {/each}
        </div>
      {/if}
      <input
        type="text"
        class="ans"
        disabled={busy}
        placeholder="Type your answer…"
        value={custom[i] ?? ""}
        oninput={(e) => {
          const next = [...custom];
          next[i] = (e.currentTarget as HTMLInputElement).value;
          custom = next;
        }}
        onkeydown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            submit();
          }
        }}
      />
    </div>
  {/each}
  <span class="row">
    <button type="button" class="send" disabled={busy} onclick={submit}>Submit</button>
    <button type="button" class="dismiss" disabled={busy} onclick={ondismiss}>Dismiss</button>
    <span class="hint">The agent is paused until you answer.</span>
  </span>
</div>

<style>
  .qcard{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--warn);background:var(--surface2);font-size:12.5px}
  .qitem{display:flex;flex-direction:column;gap:6px}
  .hdr{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--muted)}
  b{color:var(--text)}
  .opts{display:flex;flex-wrap:wrap;gap:6px}
  .opt{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:none;color:var(--text);font:500 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s}
  .opt:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .opt.active{border-color:var(--accent);background:var(--accent-soft);font-weight:600}
  .ans{padding:6px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:12.5px var(--sans)}
  .ans:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-color:var(--ring)}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .send,.dismiss{height:28px;padding:0 14px;border-radius:8px;border:1px solid var(--border);font:600 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s}
  .send{background:var(--accent);color:var(--accent-ink);border-color:transparent}
  .dismiss{background:none;color:var(--text)}
  .send:hover:not(:disabled){filter:brightness(1.08)}
  .dismiss:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  button:disabled{opacity:.5;cursor:not-allowed}
  .hint{color:var(--muted);font-size:11.5px}
</style>
