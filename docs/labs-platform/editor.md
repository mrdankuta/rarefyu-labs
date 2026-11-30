# Code editor (CodeMirror 6)

The lab page's editor is one CodeMirror view that swaps a per-file `EditorState`. All new logic lives in
`apps/web/src/lib/editor/*.ts` (unit-tested with `bun test`) plus `lib/components/EditorBar.svelte`;
`routes/lab/[id]/+page.svelte` only builds states through `createEditorState`, swaps them with `swapState`,
and saves with `state.sliceDoc()`.

| Module | Job |
| --- | --- |
| `languages.ts` | extension / filename / shebang → language id; every language is a dynamic `import()` (own chunk); indent default per language |
| `guard.ts` | normal / large / read-only / binary decision, EOL detection |
| `state.ts` | builds the state (keymap, compartments, lint, completion, a11y attrs), status reporting, tab swap with scroll memory |
| `paste.ts` | re-indent multi-line paste (brace/tag languages only, never Python/YAML/Makefile) |
| `lint.ts` | JSON parse errors; parser error nodes ("syntax error") for grammar-based languages |
| `format.ts` | JSON formatter that refuses to change a number |
| `settings.ts` | wrap, visible whitespace, indentation choice; stored in `localStorage` (`rfy_editor_settings`) |

## What a student gets

- **Languages** (lazy): JS/TS/JSX/TSX, Python, HTML (+ Svelte/Vue as HTML, unlinted), CSS/SCSS/Sass, JSON, Markdown, SQL, YAML, XML/SVG, C/C++, Java, Rust, Go, PHP, shell, Makefile, Dockerfile, TOML, `.env`/`.ini`/`.properties`. Matched by extension, then filename (`Dockerfile`, `Dockerfile.dev`, `Makefile`, `.env*`, `.gitignore`, `.bashrc`…), then the `#!` line of an extensionless file. Anything else is plain text.
- **Editing**: 2-space indent for web languages, 4 for Python/Java/Rust/C++/PHP, tabs for Go and Makefiles (a Makefile keeps tabs whatever the setting says); bracket closing and matching, auto-close tags (HTML, JSX), multiple cursors (Alt-click), rectangular selection (Alt-drag), select next occurrence (Mod-D), move line (Alt-↑/↓), duplicate line (Shift-Alt-↑/↓), toggle comment (Mod-/), go to line (Mod-G, also the `Ln, Col` button), highlighted selection matches and active line, trailing-space highlight always, optional visible spaces/tabs, wrap toggle, indentation choice (auto / 2 / 4 / 8 / tabs).
- **Help**: autocompletion from the language plus every word in the open file; lint markers and a problem count (invalid JSON; syntax errors from the parser); a **Format** button for JSON (also keeps key order and refuses if a number would change).
- **Status bar**: `Ln, Col`, cursors / selected characters, problems, language, indentation, UTF-8, LF/CRLF, wrap, save state (Saved / Saving soon… / Unsaved / Changed on disk / Read-only) and the settings popover (text size, wrap, visible whitespace, indentation, auto-save, shortcut cheat sheet). Secondary items disappear in a narrow pane instead of wrapping.
- **Per tab**: cursor, selection, undo history and scroll position survive switching tabs; CRLF files stay CRLF when saved.
- **Safe by default**: a file the API only partly returned (over 256 KB) or over 1 M characters opens **read-only** (a save would cut the rest off the disk); files over 200 K characters or with a line over 5 000 characters open with lint, whitespace marks and wrapping off; binary files (the API answers 400 "binary") open a tab with a placeholder instead of "cannot open".
- **Accessibility**: Tab indents (kept on purpose, students need it), **Esc then Tab** (or Ctrl-M) leaves the editor; visible focus ring; `aria-label` with the file name (and "read only"); the settings popover is a labelled dialog that closes with Esc and returns focus to its button.
- **Mod-P / Mod-Shift-F** still belong to the page (quick open / project search); Mod-F is the editor's own find.

## Left out, and why

- **Vim / Emacs modes**: `@replit/codemirror-vim` is ~100 KB gzip and changes every key; wrong default for beginners. Not included.
- **Minimap, indentation markers, hover tooltips**: need extra packages or per-frame work for little learning value on a small pane.
- **Prettier-style formatters**: heavy; only JSON (built in) is offered.
- **ESLint / language servers**: no network or workers on student laptops; the parser's error nodes are free.
- **Auto re-indent of Python pastes**: indentation is meaning in Python; the paste is left exactly as copied.

## Bundle

Measured with `vite build` on the lab route (page chunk plus its static imports, minified):

| | raw | gzip |
| --- | --- | --- |
| before (main `b39b8bb`) | 910,784 B | 321,501 B |
| after | 699,098 B (-23%) | 236,273 B (-26%) |

The first load drops because the six existing languages are no longer in the initial chunk; each language
(10–35 KB gzip) is fetched when a file of that type is first opened. Highlighting appears a moment after the text.

## Tests

`cd apps/web && bun test` (editor modules), `bun run check`, and the live spec
`cd e2e && E2E_BASE_URL=http://localhost:<web port> bunx playwright test tests/editor.spec.ts --workers=1`
(run it with the path: the pattern `editor` also matches a checkout directory called `feat-editor`).
See `local-run.md` for the API + vite setup.
