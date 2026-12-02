import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "../src/app";
import { DockerDriver } from "../src/drivers/docker";
import { LocalDriver } from "../src/drivers/local";
import { clearPlaygrounds } from "../src/playgrounds";
import { startServer } from "../src/server";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn: () => string, needle: string, timeoutMs = 4000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn().includes(needle)) return true;
    await sleep(40);
  }
  return fn().includes(needle);
}

describe("terminal is a real pty (issue #21)", () => {
  test("job control available, no tty warnings, Ctrl-C interrupts foreground", async () => {
    const d = new LocalDriver();
    const id = `pty-${crypto.randomUUID()}`;
    await d.create(id);
    const t = await d.openTerminal(id, "t1");
    t.write("tty; sleep 30\n");
    await sleep(500);
    t.write("\x03"); // Ctrl-C -> SIGINT to foreground group
    await sleep(300);
    t.write("echo DONE_$((6*7))\n");
    await sleep(500);
    const out = t.scrollback();
    expect(out).not.toContain("cannot set terminal process group");
    expect(out).not.toContain("no job control");
    expect(out).toMatch(/\/dev\/(pts|tty)/);
    expect(out).toContain("DONE_42");
    t.kill();
  });

  test("resize changes the pty geometry the shell sees", async () => {
    const d = new LocalDriver();
    const id = `pty-${crypto.randomUUID()}`;
    await d.create(id);
    const t = await d.openTerminal(id, "t1");
    t.write("stty size\n");
    await sleep(400);
    expect(t.scrollback()).toContain("24 80");
    t.resize(132, 41);
    t.write("stty size\n");
    await sleep(400);
    expect(t.scrollback()).toContain("41 132");
    t.kill();
  });
});

describe("dead attach/shell eviction and WebSocket keepalive (issue #82)", () => {
  test("LocalDriver evicts an exited shell so reopen spawns a fresh working shell", async () => {
    const d = new LocalDriver();
    const id = `evict-local-${crypto.randomUUID()}`;
    await d.create(id);
    try {
      const t1 = await d.openTerminal(id, "t1");
      t1.write("exit\n");
      await sleep(400);
      const t2 = await d.openTerminal(id, "t1");
      t2.write("echo ALIVE_$((2+3))\n");
      expect(await waitFor(() => t2.scrollback(), "ALIVE_5")).toBe(true);
      t2.kill();
    } finally {
      await d.destroy(id);
    }
  });

  test("DockerDriver evicts a dead attach handle when its process exits", async () => {
    const dir = mkdtempSync(join(tmpdir(), "docker-attach-"));
    const bin = join(dir, "docker");
    const counter = join(dir, "count");
    writeFileSync(
      bin,
      `#!/bin/sh
if [ "$1" = "container" ] && [ "$2" = "inspect" ]; then
  echo "true"
  exit 0
fi
if [ "$1" = "exec" ] && [ "$2" = "-it" ]; then
  n=$(cat "${counter}" 2>/dev/null || echo 0)
  n=$((n + 1))
  echo "$n" > "${counter}"
  echo "ATTACH_$n"
  while IFS= read -r line; do
    line=$(printf '%s' "$line" | tr -d '\\r')
    [ "$line" = "die" ] && exit 0
    echo "ECHO:$line"
  done
  exit 0
fi
exit 0
`,
    );
    chmodSync(bin, 0o755);

    const d = new DockerDriver({ backend: "docker", bin });
    try {
      const t1 = await d.openTerminal("ws-1", "t1");
      expect(await waitFor(() => t1.scrollback(), "ATTACH_1")).toBe(true);
      t1.write("die\n");
      await sleep(300);

      const t2 = await d.openTerminal("ws-1", "t1");
      expect(await waitFor(() => t2.scrollback(), "ATTACH_2")).toBe(true);
      t2.write("hello\n");
      expect(await waitFor(() => t2.scrollback(), "ECHO:hello")).toBe(true);
      await d.closeTerminal("ws-1", "t1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("/ws/terminal responds to ping with pong without writing to the shell", async () => {
    const api = startServer(0);
    try {
      const res = await app.request("/api/playgrounds", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      const sid = /rfy_sid=([\w-]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1] ?? "";
      const ws = new WebSocket(`ws://localhost:${api.port}/ws/terminal?session=${id}&term=t1`, {
        headers: sid ? { cookie: `rfy_sid=${sid}` } : {},
      } as never);

      const msgs: Array<{ type: string; data?: string }> = [];
      let readyResolve!: () => void;
      const ready = new Promise<void>((r) => (readyResolve = r));
      let pongResolve!: () => void;
      const pong = new Promise<void>((r) => (pongResolve = r));

      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data)) as { type: string; data?: string };
        msgs.push(m);
        if (m.type === "ready") readyResolve();
        if (m.type === "pong") pongResolve();
      };

      await ready;
      ws.send(JSON.stringify({ type: "ping" }));
      await pong;

      ws.send(JSON.stringify({ data: "echo PING_OK\n" }));
      const gotShell = await waitFor(
        () => msgs.filter((m) => m.type === "data").map((m) => m.data ?? "").join(""),
        "PING_OK",
      );
      expect(gotShell).toBe(true);
      const dataText = msgs.filter((m) => m.type === "data").map((m) => m.data ?? "").join("");
      expect(dataText).not.toContain('"type":"ping"');
      ws.close();
      await app.request(`/api/playgrounds/${id}`, {
        method: "DELETE",
        headers: sid ? { cookie: `rfy_sid=${sid}` } : {},
      });
    } finally {
      api.stop(true);
      clearPlaygrounds();
    }
  });
});
