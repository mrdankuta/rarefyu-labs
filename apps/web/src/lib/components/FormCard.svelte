<script lang="ts">
  import type { FormAnswer, FormField, FormValue } from "$lib/agent/api";
  import type { UiForm } from "$lib/agent/events";

  let {
    form,
    onanswer,
    ondismiss,
  }: {
    form: UiForm;
    onanswer: (answer: FormAnswer) => void;
    ondismiss: () => void;
  } = $props();

  const busy = $derived(form.status === "sending");

  function initialValues(): Record<string, FormValue> {
    const out: Record<string, FormValue> = {};
    for (const f of form.fields) {
      if (f.default !== undefined) out[f.key] = f.default;
      else if (f.type === "multiselect") out[f.key] = [];
      else if (f.type === "boolean") out[f.key] = false;
    }
    return out;
  }

  let values = $state<Record<string, FormValue>>(initialValues());
  let customText = $state<Record<string, string>>({});

  function isVisible(f: FormField): boolean {
    if (f.hidden) return false;
    if (!f.when?.length) return true;
    return f.when.every((cond) => {
      const cur = values[cond.key];
      return cond.op === "eq" ? cur === cond.value : cur !== cond.value;
    });
  }

  function setVal(key: string, val: FormValue) {
    values = { ...values, [key]: val };
  }

  function toggleMulti(key: string, optVal: string) {
    const prev = Array.isArray(values[key]) ? (values[key] as string[]) : [];
    const next = prev.includes(optVal) ? prev.filter((x) => x !== optVal) : [...prev, optVal];
    setVal(key, next);
  }

  function safeExternalUrl(raw?: string): string | null {
    if (!raw) return null;
    try {
      const u = new URL(raw);
      return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
    } catch {
      return null;
    }
  }

  function submit() {
    if (busy) return;
    const answer: FormAnswer = {};
    for (const f of form.fields) {
      if (!isVisible(f) || f.type === "external") continue;
      if (f.type === "string") {
        const custom = (customText[f.key] ?? "").trim();
        const picked = typeof values[f.key] === "string" ? (values[f.key] as string) : "";
        const finalStr = custom || picked;
        if (f.required && !finalStr) return;
        if (finalStr) answer[f.key] = finalStr;
      } else if (f.type === "multiselect") {
        const sel = Array.isArray(values[f.key]) ? [...(values[f.key] as string[])] : [];
        const custom = (customText[f.key] ?? "").trim();
        if (custom && !sel.includes(custom)) sel.push(custom);
        if (f.required && sel.length === 0) return;
        answer[f.key] = sel;
      } else if (f.type === "number" || f.type === "integer") {
        const raw = values[f.key];
        const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN;
        if (f.required && !Number.isFinite(num)) return;
        if (Number.isFinite(num)) answer[f.key] = f.type === "integer" ? Math.trunc(num) : num;
      } else if (f.type === "boolean") {
        answer[f.key] = Boolean(values[f.key]);
      }
    }
    onanswer(answer);
  }
</script>

<div class="fcard" role="alert" data-form={form.id}>
  {#if form.title}<div class="ftitle">{form.title}</div>{/if}
  {#each form.fields as field (field.key)}
    {#if isVisible(field)}
      <div class="ffield">
        {#if field.title}<label class="flabel" for={`frm-${form.id}-${field.key}`}>{field.title}{#if field.required}<span class="req">*</span>{/if}</label>{/if}
        {#if field.description}<p class="fdesc">{field.description}</p>{/if}

        {#if field.type === "string"}
          {#if field.options?.length}
            <div class="opts">
              {#each field.options as opt (opt.value)}
                {@const active = values[field.key] === opt.value}
                <button
                  type="button"
                  class="opt"
                  class:active
                  disabled={busy}
                  onclick={() => {
                    setVal(field.key, active ? "" : opt.value);
                    if (!active && customText[field.key]) customText = { ...customText, [field.key]: "" };
                  }}
                  title={opt.description}
                >
                  {opt.label}
                </button>
              {/each}
            </div>
          {/if}
          {#if !field.options?.length || field.custom !== false}
            <input
              id={`frm-${form.id}-${field.key}`}
              type={field.format === "email" ? "email" : field.format === "uri" ? "url" : "text"}
              class="fin"
              disabled={busy}
              placeholder={field.placeholder ?? (field.options?.length ? "Or type a custom answer…" : "Type your answer…")}
              value={field.options?.length ? (customText[field.key] ?? "") : (typeof values[field.key] === "string" ? (values[field.key] as string) : "")}
              oninput={(e) => {
                const v = (e.currentTarget as HTMLInputElement).value;
                if (field.options?.length) {
                  customText = { ...customText, [field.key]: v };
                  if (v.trim()) setVal(field.key, "");
                } else {
                  setVal(field.key, v);
                }
              }}
              onkeydown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); submit(); }
              }}
            />
          {/if}
        {:else if field.type === "multiselect"}
          <div class="opts">
            {#each field.options ?? [] as opt (opt.value)}
              {@const active = Array.isArray(values[field.key]) && (values[field.key] as string[]).includes(opt.value)}
              <button
                type="button"
                class="opt"
                class:active
                disabled={busy}
                onclick={() => toggleMulti(field.key, opt.value)}
                title={opt.description}
              >
                {opt.label}
              </button>
            {/each}
          </div>
          {#if field.custom !== false}
            <input
              id={`frm-${form.id}-${field.key}`}
              type="text"
              class="fin"
              disabled={busy}
              placeholder="Or add a custom option…"
              value={customText[field.key] ?? ""}
              oninput={(e) => { customText = { ...customText, [field.key]: (e.currentTarget as HTMLInputElement).value }; }}
              onkeydown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); submit(); }
              }}
            />
          {/if}
        {:else if field.type === "number" || field.type === "integer"}
          <input
            id={`frm-${form.id}-${field.key}`}
            type="number"
            class="fin"
            disabled={busy}
            step={field.type === "integer" ? 1 : "any"}
            min={field.minimum}
            max={field.maximum}
            value={values[field.key] !== undefined ? String(values[field.key]) : ""}
            oninput={(e) => {
              const raw = (e.currentTarget as HTMLInputElement).value;
              setVal(field.key, raw === "" ? "" : Number(raw));
            }}
          />
        {:else if field.type === "boolean"}
          <label class="bool">
            <input
              id={`frm-${form.id}-${field.key}`}
              type="checkbox"
              disabled={busy}
              checked={Boolean(values[field.key])}
              onchange={(e) => setVal(field.key, (e.currentTarget as HTMLInputElement).checked)}
            />
            <span>Yes</span>
          </label>
        {:else if field.type === "external"}
          {@const href = safeExternalUrl(field.url)}
          {#if href}
            <a class="ext" href={href} target="_blank" rel="noopener noreferrer">{field.title ?? href} ↗</a>
          {/if}
        {/if}
      </div>
    {/if}
  {/each}
  <span class="row">
    <button type="button" class="send" disabled={busy} onclick={submit}>Submit</button>
    <button type="button" class="dismiss" disabled={busy} onclick={ondismiss}>Dismiss</button>
    <span class="hint">The agent is paused until you answer.</span>
  </span>
</div>

<style>
  .fcard{display:flex;flex-direction:column;gap:10px;padding:10px 12px;border-radius:10px;border:1px solid var(--warn);background:var(--surface2);font-size:12.5px}
  .ftitle{font-weight:600;color:var(--text)}
  .ffield{display:flex;flex-direction:column;gap:6px}
  .flabel{font-weight:600;color:var(--text)}
  .req{color:var(--warn);margin-left:3px}
  .fdesc{margin:0;color:var(--muted);font-size:12px}
  .opts{display:flex;flex-wrap:wrap;gap:6px}
  .opt{height:28px;padding:0 10px;border-radius:8px;border:1px solid var(--border);background:none;color:var(--text);font:500 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s}
  .opt:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  .opt.active{border-color:var(--accent);background:var(--accent-soft);font-weight:600}
  .fin{padding:6px 10px;border-radius:8px;border:1px solid var(--border);background:var(--bg);color:var(--text);font:12.5px var(--sans)}
  .fin:focus-visible{outline:2px solid var(--ring);outline-offset:1px;border-color:var(--ring)}
  .bool{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--text)}
  .ext{color:var(--accent);text-decoration:underline;font-weight:500}
  .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  .send,.dismiss{height:28px;padding:0 14px;border-radius:8px;border:1px solid var(--border);font:600 12px var(--sans);cursor:pointer;transition:border-color .12s,background .12s}
  .send{background:var(--accent);color:var(--accent-ink);border-color:transparent}
  .dismiss{background:none;color:var(--text)}
  .send:hover:not(:disabled){filter:brightness(1.08)}
  .dismiss:hover:not(:disabled){border-color:var(--accent);background:var(--accent-soft)}
  button:disabled{opacity:.5;cursor:not-allowed}
  .hint{color:var(--muted);font-size:11.5px}
</style>
