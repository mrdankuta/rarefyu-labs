import type { TokenUsage } from "./events";

/** Compact human-readable token count (e.g. 850, 1.2k, 128k, 1.5M). */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  const v = Math.trunc(n);
  if (v < 1000) return String(v);
  if (v < 100_000) {
    const k = (v / 1000).toFixed(1).replace(/\.0$/, "");
    return `${k}k`;
  }
  if (v < 1_000_000) return `${Math.round(v / 1000)}k`;
  const m = (v / 1_000_000).toFixed(1).replace(/\.0$/, "");
  return `${m}M`;
}

export interface ContextMeter {
  label: string;
  pct: number | null;
  barPct: number;
  tone: "normal" | "warn" | "danger";
  tooltip: string;
  ariaLabel: string;
}

/** Build the compact context window meter display and breakdown tooltip from usage and contextLimit. */
export function contextMeter(usage: TokenUsage | null, contextLimit: number | null): ContextMeter | null {
  const limit =
    typeof contextLimit === "number" && Number.isSafeInteger(contextLimit) && contextLimit > 0
      ? contextLimit
      : null;
  if (!usage && !limit) return null;

  const u: TokenUsage = usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const breakdown = `Input: ${u.input.toLocaleString("en-US")} · Output: ${u.output.toLocaleString("en-US")} · Cache read: ${u.cacheRead.toLocaleString("en-US")} · Cache write: ${u.cacheWrite.toLocaleString("en-US")}`;

  if (limit !== null) {
    const rawPct = (u.total / limit) * 100;
    const pct = Math.round(rawPct);
    const barPct = Math.min(100, Math.max(0, rawPct));
    const tone: ContextMeter["tone"] = pct >= 90 ? "danger" : pct >= 75 ? "warn" : "normal";
    return {
      label: `${formatTokens(u.total)} / ${formatTokens(limit)} (${pct}%)`,
      pct,
      barPct,
      tone,
      tooltip: `Context: ${u.total.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")} (${pct}%)\n${breakdown}`,
      ariaLabel: `Context window usage: ${u.total.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} tokens (${pct}%)`,
    };
  }

  return {
    label: `${formatTokens(u.total)} tokens`,
    pct: null,
    barPct: 0,
    tone: "normal",
    tooltip: `Tokens: ${u.total.toLocaleString("en-US")}\n${breakdown}`,
    ariaLabel: `Token usage: ${u.total.toLocaleString("en-US")} tokens`,
  };
}
