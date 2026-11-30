/** Prettier-free formatter for JSON. Refuses (instead of silently altering data) when re-printing would change a number. */
export type FormatResult = { ok: true; text: string } | { ok: false; error: string };

/** Everything except whitespace outside of strings: two JSON texts with equal skeletons hold the same tokens. */
function skeleton(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') j += s[j] === "\\" ? 2 : 1;
      let tok = s.slice(i, j + 1);
      try { tok = JSON.stringify(JSON.parse(tok)); } catch { /* keep raw */ }
      out += tok; i = j;
    } else if (!/\s/.test(c)) out += c;
  }
  return out;
}

export function formatJson(text: string, indent: number | string): FormatResult {
  let v: unknown;
  try { v = JSON.parse(text); } catch (e) { return { ok: false, error: (e as Error).message }; }
  const eol = text.endsWith("\n") ? "\n" : "";
  const out = JSON.stringify(v, null, indent) + eol;
  if (skeleton(out) !== skeleton(text)) return { ok: false, error: "Formatting would change a number (too large or too precise for JavaScript), so nothing was changed." };
  return { ok: true, text: out };
}
