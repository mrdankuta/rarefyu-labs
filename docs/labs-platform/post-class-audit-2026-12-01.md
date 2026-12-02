# Post-Class Investigation Report (2026-12-01)

> **Context:** Extensive workshop usage on **2026-12-01** with **50+ concurrent learners** on production (`2.29.138.70` / `ailabs.rarefytech.com`).
> This report documents production forensics, codebase root causes, and recommended solutions for every reported issue and feature request.

---

## 1. CRITICAL: Wiped Workspaces on Re-Login (e.g., `HB5F-KE9X`)

### Production Forensics (`HB5F-KE9X`)

**Status:** The student's files are **still on the production server and recoverable** (snapshots are retained for 7 days in `/data/snapshots/`).

Exact timeline for seat **`HB5F-KE9X`** (seat ID `d7f9f641-1d0b-49e6-9b11-1d01f103ecda`, label `Oseyemenre Roberta Odianosen`) from production Caddy logs and `/data/seats/sessions.json`:

1. **`2026-12-01 11:35:59 UTC`**: Logged in with `HB5F-KE9X` (`POST /api/playgrounds` → `201`). Created workspace `e3addfdc-a37a-4645-80c4-a64eeeb2f2a9` and worked for ~80 minutes (`index.html`, `app.js`, `data.js`, `styles.css`).
2. **`2026-12-01 13:07:40 UTC`**: `DELETE /api/playgrounds/e3addfdc-a37a-4645-80c4-a64eeeb2f2a9` was called (`200`). The API tarred `/home/student/workspace` to `/data/snapshots/e3addfdc-a37a-4645-80c4-a64eeeb2f2a9.tar.gz` (19,180 bytes) and permanently deleted the container and its named volume `rfy-e3addfdc-a37a-4645-80c4-a64eeeb2f2a9-home`.
3. **`2026-12-01 13:22:43 UTC`**: Student logged back in with `HB5F-KE9X` (`POST /api/playgrounds` → `201`). `liveSessionForSeat()` returned `undefined`, so the API silently minted a brand-new empty workspace `208da771-02b2-4633-87ae-e2275a72d53c` (containing only starter `AGENTS.md` and `README.md`).

The same pattern affected multiple other learners on Dec 1 — each has a `DELETE /api/playgrounds/<id>` followed by a fresh `POST /api/playgrounds`, with snapshots preserved in `/data/snapshots/`:
- `15a137a0-62ea-4e99-bec0-459210bbab12.tar.gz` (`project1/index.html`, `kuta/index.html`)
- `190c8f6c-dd20-4a95-b45d-aa344d07acaa.tar.gz` (`index.html`)
- `ace603ed-bb6b-4ef3-af41-248a81b1c47f.tar.gz` (`tickets/*`, `index.html`, `GLOSSARY.md`, `map.md`)
- `eb378388-aced-48f3-bb69-5ca49d27296f.tar.gz` (`tickets/*`, `index.html`, `GLOSSARY.md`, `map.md`)
- `8e05b062-d26f-4512-b3df-1c652f0958e3.tar.gz` (`tickets/*`, `index.html`, `GLOSSARY.md`, `MAP.md`)
- `bf9fb07c-d44c-403b-ac2b-7a7b44a53d9b.tar.gz` (`wayfinder/*`, `WAYFINDER-MAP.md`, `index.html`, `GLOSSARY.md`)

### Codebase Root Causes

1. **Misleading "Stop" button permanently deletes all files:**
   - In `apps/web/src/routes/lab/[id]/+page.svelte:1238-1242`, the header button reads **Stop** → *"Stop this workspace? [yes, stop] [keep]"*. Learners assume "Stop" means *pause, log out, or stop a stuck process*, but confirming sends `DELETE /api/playgrounds/${id}`.
   - `apps/api/src/app.ts:554-560` handles `DELETE` by calling `destroyPlayground(id)` + `retireWorkspace(id)` (`apps/api/src/lifecycle.ts:26-35`), which calls `driver.destroy(id)` (`apps/api/src/drivers/docker.ts:460-465`) — running `docker rm -f` and **`docker volume rm -f`**.
2. **Volumes are keyed by ephemeral workspace UUID, not `seatId`:**
   - Workspace IDs are random UUIDs (`crypto.randomUUID()` in `apps/api/src/playgrounds.ts:194`), and Docker volumes are named `rfy-${sessionId}-home` (`apps/api/src/drivers/docker.ts:138`).
   - Whenever `liveSessionForSeat(seat.id)` returns `undefined`, `POST /api/playgrounds` (`apps/api/src/app.ts:379-448`) silently creates a new UUID and empty volume with no warning.
3. **Additional data-loss vectors in the codebase:**
   - **TTL mismatch trap:** Default `SEAT_TTL_MIN=480` (8 hours) vs `SEAT_CODE_TTL_MIN=1440` (24 hours) in `infra/compose.yaml:102-103` (prod currently overrides both to `20160` = 14 days, so TTL was not the Dec 1 trigger, but any deployment without the override wipes workspaces after 8 hours while the seat code remains valid).
   - **5-second `sessions.json` flush window + aggressive boot `reconcile()`:** Live session records are kept in memory (`apps/api/src/playgrounds.ts:44`) and flushed to `${DATA_DIR}/sessions.json` every 5 seconds (`apps/api/src/session-store.ts:38`, `apps/api/src/index.ts:20`). If the API crashes before flushing or `sessions.json` is missing/corrupt (`session-store.ts:24-35`), boot-time `reconcile()` (`apps/api/src/index.ts:19-23`, `apps/api/src/reconcile.ts:111-123`) treats existing workspace containers/volumes as unowned orphans and destroys them.
   - **Files outside `/home/student`:** Rootfs is `--read-only` and `/tmp` is `--tmpfs /tmp:exec,size=512m` (`docker.ts:200`), so anything saved in `/tmp` is lost on 20-minute idle hibernation (`docker stop`).

### Solutions

- **Immediate recovery:** Extract `/data/snapshots/e3addfdc-a37a-4645-80c4-a64eeeb2f2a9.tar.gz` (and any other affected student snapshots) into their current `rfy-<id>-home/_data/workspace/` volume before the 7-day snapshot retention cleanup (`lifecycle.ts:145-160`).
- **Replace the misleading "Stop" button for seat workspaces:**
  - Replace **Stop** in the header with **Log out / Leave** (clears session cookie / navigates to `/`, leaving the workspace to hibernate after 20 minutes with files intact) or **Hibernate** (`docker stop`, preserving container and volume).
  - Gate any destructive wipe behind an explicit **"Delete workspace (wipes all files)"** action with clear data-loss warning/confirmation (or restrict to admin).
- **Persist volumes by `seatId` (`rfy-seat-${seatId}-home`):** Re-attaching the deterministic seat volume preserves `/home/student` (workspace files + OpenCode chat history) across container recreations. Only delete the seat volume on explicit admin destroy or seat revocation/expiry.
- **Harden `sessions.json` and `reconcile()`:** Flush `sessions.json` atomically and immediately on workspace create/destroy, and refuse to mass-wipe volumes if `sessions.json` fails to load/parse.

---

## 2. Chat Layout: Conversations Getting Stuck Spinning ("Working…")

### Root Causes

1. **Startup race on initial SSE connect:** `boot()` (`apps/web/src/lib/agent/chat.svelte.ts:102-110`) starts `client.subscribe()` asynchronously and immediately sets `phase = "ready"`. `ChatPanel.svelte:16` allows sending without waiting for `conn === "live"`. `apps/web/src/lib/agent/api.ts:161` has `if (!first) h.onReconnect()`, skipping `resync()` on initial connect — so any turn that completes or prompts before SSE finishes opening leaves `chat.running = true` forever.
2. **No periodic reconciliation while `chat.running === true`:** `st.running` is only cleared by three SSE events (`session.execution.succeeded`, `session.execution.interrupted`, `session.execution.failed` in `apps/web/src/lib/agent/events.ts:130-142`) or `resync()`. Because the 60s `SILENCE_MS` watchdog (`api.ts:149-170`) resets on *any* received bytes (including keepalives or events for other sessions), a missed or unparseable event leaves the spinner running forever.
3. **Silent `resync()` failure:** On SSE reconnect, `resync()` (`chat.svelte.ts:155-181`) catches and ignores errors (`catch { ... }` at line 179) with no retry, stranding `running = true` if a transient fetch fails.
4. **"Stop" button cannot unstick a stuck turn:** `stop()` (`chat.svelte.ts:302-308`) only calls `resync()` if `this.conn !== "live"`. When `conn === "live"` and the server is already idle, `interrupt()` emits no event and `chat.running` remains `true`.
5. **Unhandled interactive events and child-session permissions:**
   - `applyEvent()` (`events.ts:113-194`) ignores unknown events (`default: return;`). Events such as `question.asked` (interactive prompt) or `session.step.failed` are dropped, leaving the agent waiting or failed while the UI spins.
   - `onEvent()` filters strictly by `ev.data?.sessionID !== this.sessionId` (`chat.svelte.ts:205`) and `resync()` only queries `listPermissions(this.sessionId)`. If a `task` subagent child session emits `permission.asked`, it is silently ignored and the parent tool hangs.
6. **Tool spinners not cleared on live turn-end:** Unlike `stateFromMessages()` (`events.ts:217`), `applyEvent()` does not finalize lingering `"running"` tool parts when `session.execution.succeeded|interrupted|failed` arrives (`events.ts:130-142`).
7. **SSE redactor buffering & connection tracking leak:** `createSseRedactor().push()` (`apps/api/src/agent-redact.ts:66-80`) buffers until `\n\n`. Single-newline keepalive comments (`: heartbeat\n`) are buffered indefinitely, which can trigger the 60s client `SILENCE_MS` watchdog or Cloudflare's 100s read timeout. Also `untrack()` in `apps/api/src/agent-proxy.ts:165, 180` is not called on normal upstream stream close, leaking `conns` entries.

### Solutions

- Always run `resync()` on initial SSE connect when a session exists, and retry `resync()` with backoff on transient errors.
- Add a lightweight reconciliation poll while `chat.running === true` (e.g., every 10–15s check `GET /api/session/active` + pending permissions; if the session is idle on the server, run `resync()`).
- Make `stop()` always reconcile (`resync()` immediately or if no `interrupted` event arrives within 1–2s).
- Handle `question.asked`, `session.step.failed`, and child-session permissions, and finalize lingering `"running"` tool parts on live turn-end events.
- Emit `: keepalive\n\n` every 25s in `agent-proxy.ts`, flush single-line SSE comments in `agent-redact.ts`, and call `untrack()` on normal stream completion.

---

## 3. Terminal: Disconnects, Broken Reconnect, and Typing Lag

### A. Why It Disconnects

- **Zero WebSocket keepalives + Cloudflare 100s / Bun 120s idle timeouts:**
  - Frontend (`apps/web/src/routes/lab/[id]/+page.svelte:817-846`) sends WS frames only on keystrokes or resize — no ping timer.
  - API (`apps/api/src/server.ts:31-35, 91-162`) sets no `websocket.sendPings` or `idleTimeout` (Bun defaults to 120s).
  - Traffic flows through Cloudflare → Caddy (`infra/Caddyfile:12-15, 78`). **Cloudflare drops idle WebSockets after 100 seconds** of inactivity.
  - `ws.onclose` (`+page.svelte:842`) does not auto-reconnect; it sets `termState[name] = "disconnected"` and prints `[disconnected — hit ⟳ reconnect]`.

### B. Why Clicking "Reconnect" Breaks the Terminal

Three compounding bugs force learners to close the tab and open a new one:
1. **Old `XTerm` is never disposed or cleared from DOM:** `reconnectTerm(name)` (`+page.svelte:787-791`) deletes `termObjs[name]` without calling `old.term.dispose()` (unlike `closeTab()` at line 917). `attachTermNow()` mounts a second `.xterm` inside the same `<div class="termwrap">`. Because `.termwrap :global(.xterm) { height: 100% }` (`+page.svelte:1727`) and `.card { overflow: hidden }` (`+page.svelte:1617`), the old dead `.xterm` stays visible at 100% height while the live `.xterm` is clipped out of view.
2. **Async `old.ws.onclose` race:** Closing `old.ws` triggers `onclose` asynchronously *after* `attachTermNow()` opens the new WS, overwriting `termState[name]` back to `"disconnected"` because `onclose` does not check `termObjs[name]?.ws === ws`.
3. **Backend caches dead `Attach` handles forever:** `DockerDriver.openTerminal()` (`apps/api/src/drivers/docker.ts:37-65, 237-261`) caches `new Attach(...)` in `this.attaches` and never hooks `this.proc.exited` to evict dead processes. Every reconnect reattaches to the dead `Attach` (replaying stale `ring` scrollback and swallowing writes) until `closeTerminal()` deletes the entry.

### C. Why Typing Lags Heavily (50+ Concurrent Users)

1. **Background `docker` CLI spawn storm from frontend polling:**
   - **Every 5s/user** (`refreshTree` at `+page.svelte:1203`): spawns 2 `docker` CLI processes (`container inspect` + `exec find`). `document.hidden` is only evaluated once at `onMount`, so background tabs continue polling every 5s.
   - **Every 3s/user** (`checkBrowser` at `+page.svelte:1100-1104`, active by default in Chat layout): spawns 2 `docker` CLI processes (`container inspect` + `container inspect` IP), and the interval is never cleared in `onDestroy`. (Confirmed in prod Caddy logs: `preview?port=3000` takes ~65ms every 3s and `tree` takes ~115ms every 5s.)
   - **Per file change** (`trackChanges` at `+page.svelte:334-347` → `driver.readFile()` at `docker.ts:501-513`): spawns 4 `docker` CLI processes per file (`inspect`, `test -f`, `wc -c`, `head -c`).
   - At **50 concurrent users**, `refreshTree` + `checkBrowser` alone spawn **~53 Go `docker` CLI processes per second (>3,000/min)**, plus disk-quota `du -sxk` workers (`apps/api/src/disk-quota.ts:133`).
   - `docker-proxy` (`infra/docker-proxy/src/server.ts:130-142`) only caches hex container IDs (`isHex(ref)`), never container names (`rfy-<id>`). Every `docker` CLI call by name triggers an extra `GET /containers/rfy-<id>/json` round-trip to `dockerd` inside single-threaded `docker-proxy`, which also caps total concurrent connections at **256** (`server.ts:20`).
2. **Heavy per-keystroke hop count & allocations:**
   - Keystroke → `JSON.stringify` → WS → Cloudflare → Caddy → Bun API (`JSON.parse`) → host PTY → persistent Go `docker exec -it` → `docker-proxy` (`cat(c.buf, new Uint8Array(d))` + `pump(c)` on every chunk, `infra/docker-proxy/src/server.ts:165, 311`) → `dockerd` → `containerd-shim` → gVisor `runsc` → `tmux` → `bash` → full return trip.
   - `Attach.emit()` (`docker.ts:52-55`) runs `this.ring = (this.ring + text).slice(-RING_MAX)`, reallocating a ~50KB string on every echoed chunk.

### Solutions

- **Eliminate idle disconnects:** Send WS keepalive pings every 25–30s (well under Cloudflare's 100s timeout), raise Bun `websocket.idleTimeout`, and add automatic exponential-backoff reconnect on `ws.onclose` (excluding `4403` / intentional close).
- **Fix broken reconnect:** Reuse the existing `XTerm` instance (or call `old.term.dispose()` and clear `termEls[name]`), guard WS callbacks with `termObjs[name]?.ws === ws`, and evict dead `Attach` instances on `this.proc.exited` in `DockerDriver`.
- **Eliminate typing lag:**
  - Cache container running state & IP in `DockerDriver` (invalidate on hibernate/wake/destroy).
  - Cache container-name → ownership in `docker-proxy` and raise `maxConnections` (e.g., 1024).
  - Throttle/pause `refreshTree` and `checkBrowser` when `document.hidden` (evaluated per tick), clear `checkBrowser` interval on `onDestroy`, and coalesce `readFile` checks into 1 `exec`.
  - Replace `this.ring = (this.ring + text).slice(-RING_MAX)` with a bounded chunk array.
  - *(Optional architectural follow-up)* Talk directly to the Docker Engine Unix socket via `docker-proxy` or proxy terminal WS to OpenCode's `/api/pty`.

---

## 4. Terminal Prompt Improvements (Git Branch & Status)

### Findings

- `DockerDriver.create()` (`apps/api/src/drivers/docker.ts:194, 205`) passes `-e "PS1=\u@playground:\w$ "`, **but** `tmux new-session` starts a login shell (`-bash`), which sources Debian's `~/.profile` → `~/.bashrc` and overwrites `PS1` with plain uncolored `\u@\h:\w\$ ` (`student@playground:~/workspace$ `).
- `git` (and `/usr/lib/git-core/git-sh-prompt`) is already installed in `images/base-lab/Dockerfile:8-17`, and `/etc/bash.bashrc` is already customized at line 79.

### Solution

- Configure a fast, colorized `PROMPT_COMMAND` / `PS1` in `/etc/bash.bashrc` (so it applies to both new and existing persistent home volumes) using `git-sh-prompt` or a lightweight `git status --porcelain=v2 --branch` helper to show:
  - Colorized shortened path (`~/workspace` → `workspace`)
  - Current git branch (e.g., `(main)`)
  - Staging/commit/working-tree status indicators (`*` unstaged, `+` staged, `?` untracked, `↑`/`↓` ahead/behind).

---

## 5. Chat Layout: View, Manage, and Resume Previous Conversations

### Findings

- OpenCode 2.4.1 (`@opencode/cli@2.4.1`) persists all sessions and messages under `$HOME` inside the workspace volume.
- `AgentClient.listSessions(limit = 20)` (`apps/web/src/lib/agent/api.ts:35, 125`) is already implemented (`GET /api/session?limit=20&order=desc`) **but is completely unused**.
- `apps/web/src/lib/agent/storage.ts:1-12` only stores a single latest session ID (`rfy_chat_session:${workspaceId}`). Clicking "New conversation" (`chat.svelte.ts:332-339`) clears it, making older sessions unreachable in the UI.
- `session.renamed` SSE events are ignored in `applyEvent()` (`events.ts`).

### Solution

- Add `deleteSession(id)` (`DELETE /api/session/:id`) and `renameSession(id, title)` (`PATCH /api/session/:id`) to `AgentClient`, plus `sessions`, `loadSessions()`, `selectSession(id)`, `deleteSession(id)`, and `renameSession(id, title)` to `ChatController`.
- Handle `session.renamed` in `applyEvent()` so auto-titles appear live.
- Add a collapsible **Conversations** drawer/dropdown in `ChatPanel.svelte` with title, timestamp, active/running badge, inline rename, delete (with confirmation), and "+ New".

---

## 6. Chat Layout: Edit a Previously Sent Prompt

### Findings

- User messages in `ChatPanel.svelte:82-83` are static text (`<div class="bub">{m.text}</div>`).
- OpenCode 2.4.1 supports `POST /api/session/:id/revert` and `POST /api/session/:id/fork`, and `agent-proxy.ts:8-10` already forwards both.

### Solution

- Add `revertSession(id, messageId)` and `forkSession(id, messageId)` to `AgentClient`.
- Add an **Edit** action on user message bubbles in `ChatPanel.svelte` opening an inline editor with **"Rewind & resend"** (reverts conversation + file changes to before that message, refreshes file tree, and sends the updated prompt) and **"Fork & resend"** (branches a new session from that point).

---

## 7. Chat Layout: Context Directory, `@` Mentions, `/` Skills, Git Indicator, Context Window

| Feature | Current State | Proposed Solution |
|---|---|---|
| **Change context directory (`cwd`)** | `opencode serve` runs fixed at workspace root (`docker.ts:351`). `/api/location` is only read for path normalization (`api.ts:78-91`). | Add a directory selector pill in `ChatPanel` populated from workspace directories; pass selected directory to OpenCode session/prompt requests and clamp strictly inside `/home/student/workspace` in `agent-proxy.ts`. |
| **`@` file/folder mentions** | Plain `<textarea>` sending `{ text }` (`ChatPanel.svelte:127-135`). | Add an `@` fuzzy-autocomplete popover backed by the workspace file tree with keyboard navigation, inserting `@relative/path` (or structured file parts). |
| **`/` skills & commands** | 27+ skills installed in `/home/student/.agents/skills/` (`Dockerfile:52-71`), no UI picker. | Add a `/` autocomplete palette triggered at start of line/input, populated from OpenCode commands + installed skills (`SKILL.md` frontmatter), showing name and description. |
| **Git branch / worktree badge** | Not shown (`agent-proxy.ts:9` already forwards `/api/vcs`). | Poll/query `GET /api/vcs` on boot, turn end, and directory change to display a compact branch/worktree badge in `ChatPanel`. |
| **Context window usage meter** | `session.usage.updated` SSE event exists (`events.test.ts:83`) but is ignored in `applyEvent()`. `/api/model` is blocked by `BLOCKED` (`agent-proxy.ts:49`). | Handle `session.usage.updated` in `events.ts` and hydrate usage on `resync()`; expose safe `contextLimit` (integer only) on `GET /api/playgrounds/:id/agent` without unblocking `/api/model`; render a compact usage meter + token breakdown tooltip. |

---

## Recommended Priority Order

1. **P0 — Data safety & immediate recovery:** Recover `HB5F-KE9X` and affected Dec 1 snapshots; replace misleading **Stop** button; key seat volumes by `seatId`; harden `sessions.json` flush & `reconcile()`.
2. **P1 — Reliability & 50+ user performance:** Terminal WS keepalives + auto-reconnect + `reconnectTerm` & `Attach` fixes; eliminate `docker` CLI polling storm (`DockerDriver` cache + `docker-proxy` name cache/cap); fix chat stuck-spinner bugs & SSE keepalives.
3. **P2 — Chat & Terminal UX:** Conversation history/switcher; edit/revert/fork prompt; git branch badge & context window meter; context directory selector; `@` mentions & `/` skills palette; git-aware bash prompt in `base-lab`.
