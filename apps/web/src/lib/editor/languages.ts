/** Language detection (extension, filename, shebang) and lazy language loading for the code editor.
 *  Every language is a dynamic import so none of them is in the lab route's initial chunk. */
import type { Extension } from "@codemirror/state";
import { StreamLanguage, type StreamParser } from "@codemirror/language";

export interface LangDef {
  label: string;
  load: () => Promise<Extension>;
  /** 2 for web languages, 4 for python and friends; tabs for go and make. */
  indent: { size: number; tabs: boolean };
}

const legacy = async (p: Promise<Record<string, StreamParser<unknown>>>, key: string): Promise<Extension> => StreamLanguage.define((await p)[key]);
const two = { size: 2, tabs: false }, four = { size: 4, tabs: false }, tab = { size: 4, tabs: true };

export const LANGUAGES: Record<string, LangDef> = {
  javascript: { label: "JavaScript", indent: two, load: async () => (await import("@codemirror/lang-javascript")).javascript() },
  jsx: { label: "JSX", indent: two, load: async () => (await import("@codemirror/lang-javascript")).javascript({ jsx: true }) },
  typescript: { label: "TypeScript", indent: two, load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true }) },
  tsx: { label: "TSX", indent: two, load: async () => (await import("@codemirror/lang-javascript")).javascript({ typescript: true, jsx: true }) },
  python: { label: "Python", indent: four, load: async () => (await import("@codemirror/lang-python")).python() },
  html: { label: "HTML", indent: two, load: async () => (await import("@codemirror/lang-html")).html() },
  css: { label: "CSS", indent: two, load: async () => (await import("@codemirror/lang-css")).css() },
  scss: { label: "SCSS", indent: two, load: async () => (await import("@codemirror/lang-sass")).sass({ indented: false }) },
  sass: { label: "Sass", indent: two, load: async () => (await import("@codemirror/lang-sass")).sass({ indented: true }) },
  json: { label: "JSON", indent: two, load: async () => (await import("@codemirror/lang-json")).json() },
  markdown: { label: "Markdown", indent: two, load: async () => (await import("@codemirror/lang-markdown")).markdown() },
  sql: { label: "SQL", indent: two, load: async () => (await import("@codemirror/lang-sql")).sql() },
  yaml: { label: "YAML", indent: two, load: async () => (await import("@codemirror/lang-yaml")).yaml() },
  xml: { label: "XML", indent: two, load: async () => (await import("@codemirror/lang-xml")).xml() },
  cpp: { label: "C/C++", indent: four, load: async () => (await import("@codemirror/lang-cpp")).cpp() },
  java: { label: "Java", indent: four, load: async () => (await import("@codemirror/lang-java")).java() },
  rust: { label: "Rust", indent: four, load: async () => (await import("@codemirror/lang-rust")).rust() },
  go: { label: "Go", indent: tab, load: async () => (await import("@codemirror/lang-go")).go() },
  php: { label: "PHP", indent: four, load: async () => (await import("@codemirror/lang-php")).php() },
  shell: { label: "Shell", indent: two, load: () => legacy(import("@codemirror/legacy-modes/mode/shell"), "shell") },
  makefile: { label: "Makefile", indent: tab, load: () => legacy(import("@codemirror/legacy-modes/mode/shell"), "shell") },
  dockerfile: { label: "Dockerfile", indent: two, load: () => legacy(import("@codemirror/legacy-modes/mode/dockerfile"), "dockerFile") },
  toml: { label: "TOML", indent: two, load: () => legacy(import("@codemirror/legacy-modes/mode/toml"), "toml") },
  properties: { label: "Properties / .env", indent: two, load: () => legacy(import("@codemirror/legacy-modes/mode/properties"), "properties") },
};

const EXT: Record<string, string> = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  py: "python", pyw: "python", html: "html", htm: "html", svelte: "html", vue: "html", css: "css", scss: "scss", sass: "sass",
  json: "json", jsonc: "json", webmanifest: "json", md: "markdown", markdown: "markdown", mdx: "markdown",
  sql: "sql", yml: "yaml", yaml: "yaml", xml: "xml", svg: "xml", xsd: "xml", c: "cpp", h: "cpp", cc: "cpp", cpp: "cpp", hpp: "cpp", cxx: "cpp",
  java: "java", rs: "rust", go: "go", php: "php", sh: "shell", bash: "shell", zsh: "shell", toml: "toml", ini: "properties",
  properties: "properties", env: "properties", dockerfile: "dockerfile", mk: "makefile",
};
const NAMES: Record<string, string> = {
  makefile: "makefile", gnumakefile: "makefile", dockerfile: "dockerfile", ".gitignore": "shell", ".dockerignore": "shell", ".gitattributes": "shell",
  ".bashrc": "shell", ".zshrc": "shell", ".profile": "shell", ".bash_profile": "shell", ".editorconfig": "properties",
  ".prettierrc": "json", ".babelrc": "json", ".eslintrc": "json", ".npmrc": "properties",
};
const SHEBANG: [RegExp, string][] = [
  [/\b(ba|z|da|k)?sh\b/, "shell"], [/\bpython[\d.]*\b/, "python"], [/\b(node|deno|bun)\b/, "javascript"], [/\bphp\b/, "php"],
];

/** Language id for a path. The extension wins; then well-known filenames (Dockerfile, Makefile, .env*, .gitignore);
 *  then the shebang line of an extensionless file. Anything else is "text". */
export function detectLanguage(path: string, firstLine = ""): string {
  const base = (path.split("/").pop() ?? path).toLowerCase();
  if (NAMES[base]) return NAMES[base];
  if (/^dockerfile[.-]/.test(base)) return "dockerfile";
  if (base === ".env" || base.startsWith(".env.")) return "properties";
  const dot = base.lastIndexOf(".");
  if (dot > 0 && EXT[base.slice(dot + 1)]) return EXT[base.slice(dot + 1)];
  if (dot <= 0 && firstLine.startsWith("#!")) for (const [re, id] of SHEBANG) if (re.test(firstLine)) return id;
  return "text";
}

export const languageLabel = (id: string) => LANGUAGES[id]?.label ?? "Plain text";
export const indentFor = (id: string): { size: number; tabs: boolean } => LANGUAGES[id]?.indent ?? two;

const cache = new Map<string, Promise<Extension>>();
/** Resolves to the language extension, or [] for plain text or a failed chunk load (the editor must keep working offline-ish). */
export function loadLanguage(id: string): Promise<Extension> {
  const def = LANGUAGES[id];
  if (!def) return Promise.resolve([]);
  let p = cache.get(id);
  if (!p) { p = def.load().catch(() => { cache.delete(id); return [] as Extension; }); cache.set(id, p); }
  return p;
}
