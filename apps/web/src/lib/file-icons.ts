// File-tree icons: small inline SVGs, drawn here (no third-party icon set, no runtime requests). Pure, no DOM.
// The markup is built ONLY from the fixed tables below, never from a file name, so it is safe to render with {@html}.

export interface Icon { svg: string; color: string }

const S = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"';
const wrap = (inner: string) => `<svg ${S}>${inner}</svg>`;

const SHEET = '<path d="M4 1.6h5.2L12.6 5v9.4H4z" opacity=".8"/><path d="M9.2 1.6V5h3.4" opacity=".8"/>';
const GLYPH = {
  code: '<path d="M7 8.2 5.6 9.6 7 11M9.4 8.2l1.4 1.4-1.4 1.4"/>',
  braces: '<path d="M7 8H6.4v3H7M9.4 8H10v3h-.6" />',
  hash: '<path d="M7 8l-.5 3.4M9.6 8l-.5 3.4M5.9 9h4.4M5.7 10.6h4.4"/>',
  lines: '<path d="M6 8.4h4.4M6 10h4.4M6 11.6h2.6"/>',
  gear: '<circle cx="8.3" cy="9.8" r="1.5"/><path d="M8.3 7.6v.7M8.3 11.3v.7M6.1 9.8h.7M9.8 9.8h.7"/>',
  image: '<path d="M5.8 11.8 7.6 9.6l1.3 1.4.9-1 1.2 1.8z"/><circle cx="6.6" cy="8.4" r=".5"/>',
  term: '<path d="M6 8.6 7.6 10 6 11.4M8.6 11.6h2"/>',
  lock: '<rect x="6" y="9.4" width="4.6" height="2.8" rx=".6"/><path d="M7 9.4V8.6a1.3 1.3 0 0 1 2.6 0v.8"/>',
  box: '<path d="M6 9.2 8.3 8l2.3 1.2v2.4L8.3 12.8 6 11.6zM6 9.2l2.3 1.2 2.3-1.2M8.3 10.4v2.4"/>',
  none: "",
} as const;
type Glyph = keyof typeof GLYPH;

const COLORS = { html: "#e8793a", css: "#4d9de0", js: "#e8c53a", ts: "#4d8fe0", json: "#d9a441", md: "#8fb3c9", py: "#5bbf7a", cfg: "#9aa7b0", img: "#b886e0", sh: "#5bbf7a", lock: "#9aa7b0", bin: "#9aa7b0", svelte: "#f0643c", def: "#7f8e99", dir: "#c9a24a", dirdim: "#7f8e99" };

function file(glyph: Glyph, color: string): Icon {
  return { svg: wrap(SHEET + GLYPH[glyph]), color };
}

const BY_EXT: Record<string, [Glyph, string]> = {
  html: ["code", COLORS.html], htm: ["code", COLORS.html], xml: ["code", COLORS.html], svg: ["code", COLORS.img],
  svelte: ["code", COLORS.svelte], vue: ["code", COLORS.py],
  js: ["braces", COLORS.js], jsx: ["braces", COLORS.js], mjs: ["braces", COLORS.js], cjs: ["braces", COLORS.js],
  ts: ["braces", COLORS.ts], tsx: ["braces", COLORS.ts],
  json: ["braces", COLORS.json], jsonc: ["braces", COLORS.json],
  css: ["hash", COLORS.css], scss: ["hash", "#e07aa9"], sass: ["hash", "#e07aa9"], less: ["hash", COLORS.css],
  md: ["lines", COLORS.md], mdx: ["lines", COLORS.md], txt: ["lines", COLORS.def], csv: ["lines", COLORS.py],
  py: ["code", COLORS.py], rb: ["code", "#e0584d"], go: ["code", "#4dc3e0"], rs: ["code", "#d98b5a"], java: ["code", "#e0584d"], c: ["code", COLORS.ts], h: ["code", COLORS.ts], cpp: ["code", COLORS.ts], php: ["code", "#8a8fe0"],
  yaml: ["gear", COLORS.cfg], yml: ["gear", COLORS.cfg], toml: ["gear", COLORS.cfg], ini: ["gear", COLORS.cfg], env: ["gear", COLORS.cfg],
  sh: ["term", COLORS.sh], bash: ["term", COLORS.sh], zsh: ["term", COLORS.sh],
  png: ["image", COLORS.img], jpg: ["image", COLORS.img], jpeg: ["image", COLORS.img], gif: ["image", COLORS.img], webp: ["image", COLORS.img], ico: ["image", COLORS.img], avif: ["image", COLORS.img],
  lock: ["lock", COLORS.lock],
  zip: ["box", COLORS.bin], gz: ["box", COLORS.bin], tar: ["box", COLORS.bin], pdf: ["box", COLORS.bin], wasm: ["box", COLORS.bin], woff: ["box", COLORS.bin], woff2: ["box", COLORS.bin],
};
const BY_NAME: Record<string, [Glyph, string]> = {
  "package.json": ["braces", "#e0584d"], "tsconfig.json": ["braces", COLORS.ts], dockerfile: ["box", COLORS.ts], makefile: ["term", COLORS.sh],
  ".gitignore": ["gear", "#e0584d"], ".env": ["gear", COLORS.js], "readme.md": ["lines", COLORS.ts], "agents.md": ["lines", COLORS.js], "claude.md": ["lines", COLORS.js], license: ["lines", COLORS.def],
};

export function iconFor(name: string, type: string, open = false): Icon {
  if (type === "dir") {
    const dim = name === ".git" || name === "node_modules" || name === ".next" || name === "dist";
    const color = dim ? COLORS.dirdim : COLORS.dir;
    return { color, svg: wrap(open ? '<path d="M1.8 4.2h4l1.2 1.4h6.2v1.4M1.8 4.2v8h10.6l1.8-5.6H4.2l-2.4 5.6" fill="currentColor" fill-opacity=".22"/>' : '<path d="M1.8 3.8h4l1.3 1.5h7.1v7H1.8z" fill="currentColor" fill-opacity=".22"/>') };
  }
  const lower = name.toLowerCase();
  const hit = BY_NAME[lower] ?? BY_EXT[lower.includes(".") ? lower.split(".").pop()! : ""];
  return hit ? file(hit[0], hit[1]) : file("none", COLORS.def);
}
